import * as fs from 'node:fs';
import { transcriptFile } from '../googleTranscript';
import type { FoundSubagent, NativeSubagents } from './hooks';

/** One step of an `agy acp` conversation record, as far as subagents need it. */
export interface TranscriptStep {
	type?: string;
	status?: string;
	content?: string;
	tool_calls?: Array<{ name?: string; args?: Record<string, string> }>;
}

/** How much of the end of the record is read, as for usage. */
const TAIL_BYTES = 256 * 1024;

/** The arguments that tell one `invoke_subagent` call from another. */
const MATCHED_ARGS = ['Prompt', 'Role', 'TypeName', 'Model'] as const;

const CHILD_ID = /"conversationId":\s*"([^"]+)"/;
const BACKGROUND_TASK = /running as a background task with task id:\s*(\S+)/;

/** Ids to pass over: those claimed by other calls, and those already started when a call began. */
interface Excluded {
	has(id: string): boolean;
}

export function parseSteps(text: string): TranscriptStep[] {
	const steps: TranscriptStep[] = [];
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		try {
			const step: unknown = JSON.parse(trimmed);
			if (step && typeof step === 'object' && !Array.isArray(step)) {
				steps.push(step as TranscriptStep);
			}
		} catch {
			// A line cut by the start of the read, or one still being written.
		}
	}
	return steps;
}

/** The record keeps each argument JSON-encoded (`"\"Pinger\""`); a value that is not is kept as it is. */
function decoded(value: string | undefined): unknown {
	if (typeof value !== 'string') {
		return value;
	}
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function sameCall(args: Record<string, string> | undefined, input: Readonly<Record<string, unknown>>): boolean {
	return MATCHED_ARGS.every(key => decoded(args?.[key]) === input[key]);
}

/**
 * The id of the child a call with these arguments started, not yet claimed by another call. A planner step's
 * calls are followed, before the next planner step, by one "Created the following subagent" step each, in order.
 */
export function childIdIn(steps: readonly TranscriptStep[], input: Readonly<Record<string, unknown>>, claimed: Excluded): string | undefined {
	for (let index = 0; index < steps.length; index++) {
		if (steps[index].type !== 'PLANNER_RESPONSE') {
			continue;
		}
		const calls = (steps[index].tool_calls ?? []).filter(call => call.name === 'invoke_subagent');
		if (calls.length === 0) {
			continue;
		}
		const ids: string[] = [];
		for (let next = index + 1; next < steps.length && steps[next].type !== 'PLANNER_RESPONSE'; next++) {
			const match = typeof steps[next].content === 'string' ? CHILD_ID.exec(steps[next].content!) : null;
			if (match) {
				ids.push(match[1]);
			}
		}
		for (let m = 0; m < calls.length; m++) {
			const id = ids[m];
			if (id !== undefined && !claimed.has(id) && sameCall(calls[m].args, input)) {
				return id;
			}
		}
	}
	return undefined;
}

/**
 * A child that has stopped ends its record with a model step that calls no tool, and waits on no background
 * command: such a command's step stays `RUNNING`, and its end comes as a system message it sends.
 */
export function isStopped(steps: readonly TranscriptStep[]): boolean {
	const last = steps[steps.length - 1];
	if (last?.type !== 'PLANNER_RESPONSE' || (last.tool_calls !== undefined && last.tool_calls.length > 0)) {
		return false;
	}
	return steps.every((step, index) => {
		if (step.status !== 'RUNNING') {
			return true;
		}
		const task = typeof step.content === 'string' ? BACKGROUND_TASK.exec(step.content)?.[1] : undefined;
		return task !== undefined && steps.slice(index + 1).some(later =>
			later.type === 'SYSTEM_MESSAGE' && typeof later.content === 'string' && later.content.includes(`sender=${task} `));
	});
}

/** The children a record names. */
function childIdsIn(steps: readonly TranscriptStep[]): Set<string> {
	const ids = new Set<string>();
	for (const step of steps) {
		const match = typeof step.content === 'string' ? CHILD_ID.exec(step.content) : null;
		if (match) {
			ids.add(match[1]);
		}
	}
	return ids;
}

async function readSteps(file: string): Promise<TranscriptStep[] | undefined> {
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(file, 'r');
	} catch {
		return undefined;
	}
	try {
		const { size } = await handle.stat();
		const length = Math.min(size, TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		let text = buffer.toString('utf8');
		if (length < size) {
			// The read started inside a line.
			text = text.slice(text.indexOf('\n') + 1);
		}
		return parseSteps(text);
	} finally {
		await handle.close();
	}
}

/** The record is written a little after the call completes, so it is read again a few times. */
export async function findChild(
	file: string,
	input: Readonly<Record<string, unknown>>,
	claimed: Excluded,
	retry: { attempts: number; delayMs: number } = { attempts: 12, delayMs: 250 },
): Promise<string | undefined> {
	for (let attempt = 0; attempt < retry.attempts; attempt++) {
		const steps = await readSteps(file);
		const id = steps && childIdIn(steps, input, claimed);
		if (id) {
			return id;
		}
		if (attempt < retry.attempts - 1) {
			await new Promise(resolve => setTimeout(resolve, retry.delayMs));
		}
	}
	return undefined;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

/**
 * The children each running `invoke_subagent` call's record already named when the call began, by parent session
 * and call id. Its own child is named only after it completes, so none of these can be it.
 */
const namedBefore = new Map<string, Promise<ReadonlySet<string>>>();

/** `agy acp` names no child over ACP; the parent's record does, right after the call. */
export const googleSubagents: NativeSubagents = {
	childOf(parentSessionId, update, claimed) {
		const input = update.rawInput;
		const callId = update.toolCallId;
		if (update.name !== 'invoke_subagent' || typeof callId !== 'string') {
			return undefined;
		}
		const file = transcriptFile(parentSessionId);
		if (!file) {
			return undefined;
		}
		const key = `${parentSessionId}\n${callId}`;
		if (update.sessionUpdate === 'tool_call') {
			namedBefore.set(key, readSteps(file).then(steps => childIdsIn(steps ?? [])));
			return undefined;
		}
		const status = update.status;
		if (update.sessionUpdate !== 'tool_call_update' || (status !== 'completed' && status !== 'failed' && status !== 'cancelled')) {
			return undefined;
		}
		const before = namedBefore.get(key);
		namedBefore.delete(key);
		// A call whose start was not seen could match a child of an earlier call; it stays as it is.
		if (status !== 'completed' || !before || !input || typeof input !== 'object' || Array.isArray(input)) {
			return undefined;
		}
		const args = input as Record<string, unknown>;
		return before
			.then(old => findChild(file, args, { has: id => claimed.has(id) || old.has(id) }))
			.then((sessionId): FoundSubagent | undefined => sessionId ? { sessionId, name: stringOf(args.Role), task: stringOf(args.Prompt) } : undefined);
	},
	async stopped(childSessionId) {
		const file = transcriptFile(childSessionId);
		const steps = file ? await readSteps(file) : undefined;
		return steps ? isStopped(steps) : false;
	},
};
