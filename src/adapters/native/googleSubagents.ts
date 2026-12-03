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
export function childIdIn(steps: readonly TranscriptStep[], input: Readonly<Record<string, unknown>>, claimed: ReadonlySet<string>): string | undefined {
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

/** A child that has stopped ends its record with a model step that calls no tool. */
export function isStopped(steps: readonly TranscriptStep[]): boolean {
	const last = steps[steps.length - 1];
	return last?.type === 'PLANNER_RESPONSE' && (last.tool_calls === undefined || last.tool_calls.length === 0);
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
	claimed: ReadonlySet<string>,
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

/** `agy acp` names no child over ACP; the parent's record does, right after the call. */
export const googleSubagents: NativeSubagents = {
	childOf(parentSessionId, update, claimed) {
		const input = update.rawInput;
		if (
			update.sessionUpdate !== 'tool_call_update' ||
			update.status !== 'completed' ||
			update.name !== 'invoke_subagent' ||
			typeof update.toolCallId !== 'string' ||
			!input ||
			typeof input !== 'object' ||
			Array.isArray(input)
		) {
			return undefined;
		}
		const file = transcriptFile(parentSessionId);
		if (!file) {
			return undefined;
		}
		const args = input as Record<string, unknown>;
		return findChild(file, args, claimed).then((sessionId): FoundSubagent | undefined =>
			sessionId ? { sessionId, name: stringOf(args.Role), task: stringOf(args.Prompt) } : undefined,
		);
	},
	async stopped(childSessionId) {
		const file = transcriptFile(childSessionId);
		const steps = file ? await readSteps(file) : undefined;
		return steps ? isStopped(steps) : false;
	},
};
