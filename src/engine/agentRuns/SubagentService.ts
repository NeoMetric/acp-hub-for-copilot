/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunClientToolWire, RunCreatedWire, RunCreateWire, RunEventWire, RunPromptWire } from '../../hosts/http/wire';
import type { ToolResult } from '../model/chat';
import type { Log } from '../ports/host';
import { isSubagentTool } from './subagentTools';

/** A root's children get the subagent tools, and their children do not. */
export const MAX_SUBAGENT_DEPTH = 2;

/** How many children of one run may have a turn running at once; a further one waits for a slot. */
export const MAX_RUNNING_CHILDREN = 3;

/** How long `read_agent` waits when it is not told, and the longest it may wait, in seconds. */
const DEFAULT_WAIT_S = 30;
const MAX_WAIT_S = 180;

export type ChildStatus = 'running' | 'idle' | 'completed' | 'failed' | 'cancelled';

/** What a child needs of the run it is opened from. */
export interface ParentProfile {
	readonly model: string;
	readonly account: string | undefined;
	readonly cwd: string;
	readonly preset: string;
	readonly clientTools: RunClientToolWire[];
	readonly instructions: RunCreateWire['instructions'];
	readonly depth: number;
}

/** What the service uses of the runs use case, which owns the child runs. */
export interface SubagentRuns {
	profileOf(runId: string): ParentProfile | undefined;
	create(input: RunCreateWire, options: { parentId: string; depth: number; reasoningEffort?: string }): Promise<RunCreatedWire>;
	prompt(runId: string, input: RunPromptWire, emit: (event: RunEventWire) => void, signal: AbortSignal): Promise<void>;
	close(runId: string): Promise<boolean>;
	/** Sends an event of a child on the parent's running turn. */
	relay(parentId: string, event: RunEventWire): void;
}

export interface SubagentDeps {
	readonly runs: SubagentRuns;
	readonly now: () => number;
	readonly log: Log;
}

/** What a subagent tool call knows of its place in the agent's turn. */
export interface SubagentCallContext {
	/** The tool call id of the agent's own `task` call, when it was found. */
	readonly toolCallId?: string;
}

interface ChildTurn {
	readonly prompt: string;
	reply: string | undefined;
}

/** One child of a run, as the tools see it. */
export interface Child {
	readonly id: string;
	readonly parentId: string;
	readonly name: string;
	readonly model: string;
	readonly startedAt: number;
	/** The tool call of the parent that started the child, which its events are tagged with. */
	readonly toolCallId: string | undefined;
	readonly turns: ChildTurn[];
	status: ChildStatus;
	/** Whether the parent is told when the turn that runs now ends. */
	notify: boolean;
	/** Set when a turn the parent is to be told of has ended and it has not been told. */
	pendingNotice: boolean;
	/** Set when the child was stopped, so its turn ends as cancelled whatever the agent answers. */
	stopped: boolean;
	abort: AbortController | undefined;
	/** Settles when the turn that runs now has ended. */
	done: Promise<void>;
}

interface Slots {
	running: number;
	readonly waiting: Array<() => void>;
}

function textResult(text: string, isError = false): ToolResult {
	return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** What a parent agent is told when a background child has finished its turn. */
export function noticeOf(child: Pick<Child, 'id' | 'name'>): string {
	return `Agent "${child.name}" (agent_id: ${child.id}) has finished. Use read_agent to read its result.`;
}

/**
 * The subagent tools of a run's agent. A child is an ordinary run, opened and driven through the
 * runs use case; the service keeps what the tools report of it.
 */
export class SubagentService {

	private readonly byParent = new Map<string, Child[]>();
	private readonly slots = new Map<string, Slots>();
	/** What waits for a change in the children of a run, by the run's id. */
	private readonly watchers = new Map<string, Set<() => void>>();

	constructor(private readonly deps: SubagentDeps) { }

	/** The children of a run, oldest first. */
	childrenOf(parentId: string): readonly Child[] {
		return this.byParent.get(parentId) ?? [];
	}

	async call(parentRunId: string, name: string, input: unknown, signal: AbortSignal, context: SubagentCallContext = {}): Promise<ToolResult> {
		if (!isSubagentTool(name)) {
			return textResult(`${name} is not a subagent tool.`, true);
		}
		const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
		try {
			switch (name) {
				case 'task':
					return await this.task(parentRunId, args, signal, context);
				case 'read_agent':
					return await this.read(parentRunId, args, signal);
				case 'write_agent':
					return this.write(parentRunId, args);
				case 'list_agents':
					return this.list(parentRunId);
				default:
					return await this.stopTool(parentRunId, args);
			}
		} catch (error) {
			return textResult(error instanceof Error ? error.message : String(error), true);
		}
	}

	/**
	 * The next background child of the run whose turn has ended and was not announced, waiting for
	 * one while a background child runs; `undefined` when none runs or the signal fires.
	 */
	async nextNotice(parentId: string, signal: AbortSignal): Promise<Child | undefined> {
		for (;;) {
			const children = this.childrenOf(parentId);
			const ready = children.find(child => child.pendingNotice);
			if (ready) {
				ready.pendingNotice = false;
				return ready;
			}
			if (signal.aborted || !children.some(child => child.notify && child.status === 'running')) {
				return undefined;
			}
			await this.changed(parentId, signal);
		}
	}

	/** Stops every child of the run that has a turn running, and settles once they have ended. */
	async stopChildren(parentId: string): Promise<void> {
		const running = this.childrenOf(parentId).filter(child => child.status === 'running');
		for (const child of running) {
			this.stop(child);
		}
		await Promise.all(running.map(child => child.done));
	}

	/** Stops and closes every child of the run, which a closed parent takes with it. */
	async closeChildren(parentId: string): Promise<void> {
		await this.stopChildren(parentId);
		await Promise.all(this.childrenOf(parentId).map(async child => {
			await this.deps.runs.close(child.id);
			if (child.status === 'idle') {
				child.status = 'completed';
			}
		}));
	}

	private async task(parentId: string, args: Record<string, unknown>, signal: AbortSignal, context: SubagentCallContext): Promise<ToolResult> {
		const name = stringOf(args.name);
		const prompt = stringOf(args.prompt);
		if (!name || !stringOf(args.description) || !prompt) {
			return textResult('task needs a name, a description and a prompt.', true);
		}
		const mode = args.mode ?? 'sync';
		if (mode !== 'sync' && mode !== 'background') {
			return textResult('mode is "sync" or "background".', true);
		}
		const child = await this.open(parentId, name, stringOf(args.model), stringOf(args.reasoning_effort), context.toolCallId);
		if (mode === 'background') {
			void this.start(child, prompt, true);
			return textResult(`Agent started in background with agent_id: ${child.id}.`);
		}
		const onAbort = (): void => this.stop(child);
		signal.addEventListener('abort', onAbort, { once: true });
		try {
			await this.start(child, prompt, false);
		} finally {
			signal.removeEventListener('abort', onAbort);
		}
		const reply = child.turns.at(-1)?.reply ?? '';
		if (child.status === 'failed') {
			return textResult(`The subagent failed: ${reply.replace(/^Failed: /, '')}`, true);
		}
		return child.status === 'cancelled' ? textResult('The subagent was cancelled.', true) : textResult(reply);
	}

	private async read(parentId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const child = this.find(parentId, args.agent_id);
		if (typeof child === 'string') {
			return textResult(child, true);
		}
		if (args.wait === true && child.status === 'running') {
			const seconds = Math.min(typeof args.timeout === 'number' && args.timeout > 0 ? args.timeout : DEFAULT_WAIT_S, MAX_WAIT_S);
			const deadline = this.deps.now() + seconds * 1000;
			while (child.status === 'running' && !signal.aborted && this.deps.now() < deadline) {
				await this.changed(parentId, signal, deadline - this.deps.now());
			}
		}
		if (child.status !== 'running') {
			child.pendingNotice = false;
		}
		const since = typeof args.since_turn === 'number' && args.since_turn > 0 ? Math.floor(args.since_turn) : 0;
		const turns = child.turns.flatMap((turn, index) => index < since ? [] : [`--- turn ${index + 1} ---\nprompt: ${turn.prompt}\nreply: ${turn.reply ?? '(still running)'}`]);
		return textResult([
			`agent_id: ${child.id}`,
			`name: ${child.name}`,
			`status: ${child.status}`,
			`model: ${child.model}`,
			`elapsed: ${Math.round((this.deps.now() - child.startedAt) / 1000)}s`,
			'',
			turns.length > 0 ? turns.join('\n\n') : '(no turns)',
		].join('\n'));
	}

	private write(parentId: string, args: Record<string, unknown>): ToolResult {
		const child = this.find(parentId, args.agent_id);
		if (typeof child === 'string') {
			return textResult(child, true);
		}
		const message = stringOf(args.message);
		if (!message) {
			return textResult('write_agent needs a message.', true);
		}
		if (child.status !== 'idle') {
			return textResult(`Agent ${child.id} is ${child.status}${child.status === 'running' ? '; wait for it to finish with read_agent, or stop it with stop_agent' : ' and cannot take a message'}.`, true);
		}
		void this.start(child, message, true);
		return textResult(`Message delivered to agent ${child.id}.`);
	}

	private list(parentId: string): ToolResult {
		const children = this.childrenOf(parentId);
		return textResult(children.length === 0 ? 'No agents.' : children.map(child => `${child.id} | ${child.name} | ${child.status} | ${child.model}`).join('\n'));
	}

	private async stopTool(parentId: string, args: Record<string, unknown>): Promise<ToolResult> {
		const child = this.find(parentId, args.agent_id);
		if (typeof child === 'string') {
			return textResult(child, true);
		}
		if (child.status !== 'running') {
			return textResult(`Agent ${child.id} is not running (${child.status}).`);
		}
		this.stop(child);
		await child.done;
		return textResult(`Agent ${child.id} stopped.`);
	}

	private find(parentId: string, id: unknown): Child | string {
		const child = typeof id === 'string' ? this.childrenOf(parentId).find(candidate => candidate.id === id) : undefined;
		return child ?? `No agent with agent_id ${typeof id === 'string' ? id : '(missing)'} in this run; list_agents shows the ones there are.`;
	}

	private async open(parentId: string, name: string, model: string | undefined, effort: string | undefined, toolCallId: string | undefined): Promise<Child> {
		const parent = this.deps.runs.profileOf(parentId);
		if (!parent) {
			throw new Error('Unknown run.');
		}
		if (parent.depth + 1 > MAX_SUBAGENT_DEPTH) {
			throw new Error(`Subagents may go ${MAX_SUBAGENT_DEPTH} levels deep; this one cannot start another.`);
		}
		const created = await this.deps.runs.create({
			model: model ?? parent.model,
			account: model === undefined ? parent.account : undefined,
			cwd: parent.cwd,
			preset: parent.preset,
			clientTools: parent.clientTools,
			instructions: parent.instructions,
		}, { parentId, depth: parent.depth + 1, reasoningEffort: effort });
		const child: Child = {
			id: created.runId, parentId, name, model: created.model, startedAt: this.deps.now(), toolCallId, turns: [],
			status: 'idle', notify: false, pendingNotice: false, stopped: false, abort: undefined, done: Promise.resolve(),
		};
		const children = this.byParent.get(parentId) ?? [];
		children.push(child);
		this.byParent.set(parentId, children);
		return child;
	}

	/** Starts a turn of the child; `notify` says the parent is told when it ends. */
	private start(child: Child, prompt: string, notify: boolean): Promise<void> {
		const turn: ChildTurn = { prompt, reply: undefined };
		child.turns.push(turn);
		child.status = 'running';
		child.notify = notify;
		child.pendingNotice = false;
		child.stopped = false;
		const abort = new AbortController();
		child.abort = abort;
		child.done = this.drive(child, turn, abort.signal).finally(() => this.ping(child.parentId));
		return child.done;
	}

	private async drive(child: Child, turn: ChildTurn, signal: AbortSignal): Promise<void> {
		let reply = '';
		let failure: string | undefined;
		let stopReason: string | undefined;
		if (await this.acquire(child.parentId, signal)) {
			try {
				await this.deps.runs.prompt(child.id, { prompt: [{ type: 'text', text: turn.prompt }] }, event => {
					this.deps.runs.relay(child.parentId, { type: 'child', agentId: child.id, ...(child.toolCallId === undefined ? {} : { toolCallId: child.toolCallId }), event });
					const update = event.type === 'update' ? event.update as { sessionUpdate?: string; content?: { text?: string } } : undefined;
					if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
						reply += update.content.text;
					} else if (event.type === 'end') {
						stopReason = event.stopReason;
					} else if (event.type === 'error') {
						failure = event.message;
					}
				}, signal);
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			} finally {
				this.release(child.parentId);
			}
		}
		const cancelled = child.stopped || stopReason === 'cancelled' || (signal.aborted && failure === undefined);
		turn.reply = cancelled ? reply : failure !== undefined ? `Failed: ${failure}` : reply;
		child.status = cancelled ? 'cancelled' : failure !== undefined ? 'failed' : 'idle';
		// A child that was stopped is not announced: whoever stopped it knows.
		child.pendingNotice = child.notify && !child.stopped;
	}

	private stop(child: Child): void {
		if (child.status === 'running') {
			child.stopped = true;
			child.notify = false;
			child.abort?.abort();
		}
	}

	/** Takes one of the run's slots for a turn; false when the signal fired while waiting for it. */
	private acquire(parentId: string, signal: AbortSignal): Promise<boolean> {
		let slots = this.slots.get(parentId);
		if (!slots) {
			slots = { running: 0, waiting: [] };
			this.slots.set(parentId, slots);
		}
		if (signal.aborted) {
			return Promise.resolve(false);
		}
		if (slots.running < MAX_RUNNING_CHILDREN) {
			slots.running++;
			return Promise.resolve(true);
		}
		const queue = slots.waiting;
		return new Promise(resolve => {
			const grant = (): void => {
				signal.removeEventListener('abort', giveUp);
				resolve(true);
			};
			const giveUp = (): void => {
				queue.splice(queue.indexOf(grant), 1);
				resolve(false);
			};
			queue.push(grant);
			signal.addEventListener('abort', giveUp, { once: true });
		});
	}

	private release(parentId: string): void {
		const slots = this.slots.get(parentId);
		if (!slots) {
			return;
		}
		const next = slots.waiting.shift();
		if (next) {
			next();
		} else {
			slots.running--;
		}
	}

	/** Settles at the next change among the children of the run, when the signal fires, or after `ms`. */
	private changed(parentId: string, signal: AbortSignal, ms?: number): Promise<void> {
		return new Promise(resolve => {
			let timer: NodeJS.Timeout | undefined;
			const watchers = this.watchers.get(parentId) ?? new Set();
			this.watchers.set(parentId, watchers);
			const wake = (): void => {
				clearTimeout(timer);
				signal.removeEventListener('abort', wake);
				watchers.delete(wake);
				resolve();
			};
			watchers.add(wake);
			if (ms !== undefined) {
				timer = setTimeout(wake, Math.max(ms, 0));
			}
			signal.addEventListener('abort', wake, { once: true });
			if (signal.aborted) {
				wake();
			}
		});
	}

	private ping(parentId: string): void {
		for (const wake of [...this.watchers.get(parentId) ?? []]) {
			wake();
		}
	}
}
