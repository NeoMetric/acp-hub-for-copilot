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

/** How many children of one root run may have a turn running at once. */
export const MAX_RUNNING_CHILDREN = 3;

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
	cancel(runId: string): boolean;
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
	/** The tool call id of the agent's own 	ask call, when it was found. */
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
}

function textResult(text: string, isError = false): ToolResult {
	return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * The subagent tools of a run's agent. A child is an ordinary run, opened and driven through the
 * runs use case; the service keeps what the tools report of it.
 */
export class SubagentService {

	private readonly byParent = new Map<string, Child[]>();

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
				default:
					return textResult(`${name} is not available yet.`, true);
			}
		} catch (error) {
			return textResult(error instanceof Error ? error.message : String(error), true);
		}
	}

	private async task(parentId: string, args: Record<string, unknown>, signal: AbortSignal, context: SubagentCallContext): Promise<ToolResult> {
		const name = stringOf(args.name);
		const prompt = stringOf(args.prompt);
		if (!name || !stringOf(args.description) || !prompt) {
			return textResult('task needs a name, a description and a prompt.', true);
		}
		const child = await this.open(parentId, name, stringOf(args.model), stringOf(args.reasoning_effort), context.toolCallId);
		return this.runSync(child, prompt, signal);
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
		const child: Child = { id: created.runId, parentId, name, model: created.model, startedAt: this.deps.now(), toolCallId, turns: [], status: 'idle' };
		const children = this.byParent.get(parentId) ?? [];
		children.push(child);
		this.byParent.set(parentId, children);
		return child;
	}

	private async runSync(child: Child, prompt: string, signal: AbortSignal): Promise<ToolResult> {
		const turn: ChildTurn = { prompt, reply: undefined };
		child.turns.push(turn);
		child.status = 'running';
		let reply = '';
		let failure: string | undefined;
		let stopReason: string | undefined;
		const abort = new AbortController();
		const onAbort = (): void => abort.abort();
		signal.addEventListener('abort', onAbort, { once: true });
		try {
			await this.deps.runs.prompt(child.id, { prompt: [{ type: 'text', text: prompt }] }, event => {
				this.deps.runs.relay(child.parentId, { type: 'child', agentId: child.id, ...(child.toolCallId === undefined ? {} : { toolCallId: child.toolCallId }), event });
				const update = event.type === 'update' ? event.update as { sessionUpdate?: string; content?: { text?: string } } : undefined;
				if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
					reply += update.content.text;
				} else if (event.type === 'end') {
					stopReason = event.stopReason;
				} else if (event.type === 'error') {
					failure = event.message;
				}
			}, abort.signal);
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		} finally {
			signal.removeEventListener('abort', onAbort);
		}
		turn.reply = failure !== undefined ? `Failed: ${failure}` : reply;
		child.status = failure !== undefined ? 'failed' : stopReason === 'cancelled' ? 'cancelled' : 'idle';
		if (failure !== undefined) {
			return textResult(`The subagent failed: ${failure}`, true);
		}
		return stopReason === 'cancelled' ? textResult('The subagent was cancelled.', true) : textResult(reply);
	}
}
