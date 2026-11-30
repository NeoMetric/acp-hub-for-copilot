/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { vi } from 'vitest';
import type { AgentSession, ForkPoint, PromptHandlers } from '../../../../src/engine/acp/agentClient';
import type { Part, ToolResult } from '../../../../src/engine/model/chat';

/** One step of what the agent does in a turn. */
export type Step =
	/** Says the text and ends the turn. */
	| { readonly say: string }
	/** Says the text, if any, then calls the tool; the next step runs once the result is back. */
	| { readonly call: string; readonly before?: string }
	/** Says the text, if any, then calls the tools at once; the next step runs once all their results are back. */
	| { readonly calls: readonly string[]; readonly before?: string }
	/** Says the text, if any, then waits until the turn is cancelled. */
	| { readonly stop: string }
	/** Says the text, if any, then fails. */
	| { readonly fail: string };

type Execute = (name: string, input: unknown, signal: AbortSignal) => Promise<ToolResult | undefined>;

/** The tool bridge the service registers its sessions with; the agent reaches a session's tools through it. */
export class FakeBridge {
	last: Execute | undefined;
	registerSession = vi.fn(async (_tools: unknown, execute: Execute) => {
		this.last = execute;
		return { url: 'http://127.0.0.1:1/mcp', token: `token-${Math.random()}` };
	});
	updateTools = vi.fn();
	unregisterSession = vi.fn();
}

/** An agent that follows a script per turn and records every operation the service asks of it. */
export class FakeAgent {
	supportsFork = true;
	supportsDelete = true;
	created: string[] = [];
	resumed: string[] = [];
	forks: Array<{ source: string; id: string; point: ForkPoint | undefined }> = [];
	closed: string[] = [];
	prompts: Array<{ sessionId: string; texts: string[] }> = [];
	/** The text of every tool result the agent was handed, in order. */
	results: string[] = [];
	/** Called once a `stop` step has said its text, so the test can stop the request. */
	onStop: (() => void) | undefined;
	/**
	 * When set, every step comes from here at the moment the agent needs it, so one turn can
	 * take its steps from several requests. The agent fails when there is none.
	 */
	replay: Step[] | undefined;

	private readonly scripts: Step[][] = [];
	private readonly executes = new Map<string, Execute>();
	private sessions = 0;
	private messages = 0;
	private release: (() => void) | undefined;

	constructor(private readonly bridge: FakeBridge) { }

	/** Queues what the agent does in its next turn. */
	script(...steps: Step[]): void {
		this.scripts.push(steps);
	}

	ensureStarted = vi.fn(async () => undefined);
	updateContext = vi.fn(async () => undefined);
	restart = vi.fn(async () => undefined);
	stopWhenIdle = vi.fn(async () => undefined);
	signInWithMethod = vi.fn(async () => undefined);
	dispose = vi.fn();
	setConfigOption = vi.fn(async () => undefined);
	setSessionModel = vi.fn(async () => undefined);
	cancel = vi.fn((_sessionId: string) => { this.release?.(); });
	hasBackgroundTasks = (): boolean => false;
	isRunning = true;
	requiresSignIn = false;
	onDidChange = (): { dispose(): void } => ({ dispose() { } });

	createSession = async (): Promise<AgentSession> => this.open(`s${++this.sessions}`, id => this.created.push(id));
	resumeSession = async (sessionId: string): Promise<AgentSession> => this.open(sessionId, id => this.resumed.push(id));
	forkSession = async (source: string, _options: unknown, point?: ForkPoint): Promise<AgentSession> =>
		this.open(`f${++this.sessions}`, id => this.forks.push({ source, id, point }));
	deleteSession = async (): Promise<boolean> => true;
	closeSession = async (sessionId: string): Promise<void> => {
		this.closed.push(sessionId);
	};

	prompt = async (sessionId: string, blocks: ReadonlyArray<{ type: string; text?: string }>, handlers: PromptHandlers): Promise<{ stopReason: string }> => {
		this.prompts.push({ sessionId, texts: blocks.map(block => block.text ?? `[${block.type}]`) });
		// A real agent answers over a pipe; the turn does not exist yet while this call is starting.
		await Promise.resolve();
		const replay = this.replay;
		const steps = replay ? [] : this.scripts.shift() ?? [{ say: `reply ${this.messages + 1}` }];
		for (;;) {
			const step = replay ? replay.shift() : steps.shift();
			if (!step) {
				if (replay) {
					throw new Error('the replay has no step for this request');
				}
				break;
			}
			if ('say' in step) {
				this.emit(sessionId, step.say, handlers);
				return { stopReason: 'end_turn' };
			}
			if ('call' in step) {
				if (step.before) {
					this.emit(sessionId, step.before, handlers);
				}
				handlers.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: `t${this.messages}` } as never);
				const execute = this.executes.get(sessionId);
				if (!execute) {
					throw new Error(`no tools for ${sessionId}`);
				}
				try {
					const result = await execute(step.call, {}, new AbortController().signal);
					this.results.push(textOfParts(result?.content ?? []));
				} catch {
					// The call was cancelled with the turn.
					return { stopReason: 'cancelled' };
				}
				// A real agent hears of the result over the bridge, after the response that carried it has opened.
				await new Promise(resolve => setTimeout(resolve, 20));
				continue;
			}
			if ('calls' in step) {
				if (step.before) {
					this.emit(sessionId, step.before, handlers);
				}
				const execute = this.executes.get(sessionId);
				if (!execute) {
					throw new Error(`no tools for ${sessionId}`);
				}
				try {
					const results = await Promise.all(step.calls.map((name, index) => {
						handlers.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: `t${this.messages}-${index}` } as never);
						return execute(name, {}, new AbortController().signal);
					}));
					this.results.push(...results.map(result => textOfParts(result?.content ?? [])));
				} catch {
					return { stopReason: 'cancelled' };
				}
				await new Promise(resolve => setTimeout(resolve, 20));
				continue;
			}
			if ('stop' in step) {
				if (step.stop) {
					this.emit(sessionId, step.stop, handlers);
				}
				const cancelled = new Promise<void>(resolve => { this.release = resolve; });
				this.onStop?.();
				await cancelled;
				return { stopReason: 'cancelled' };
			}
			if (step.fail) {
				this.emit(sessionId, step.fail, handlers);
			}
			throw new Error('the agent failed');
		}
		return { stopReason: 'end_turn' };
	};

	private open(sessionId: string, record: (id: string) => void): AgentSession {
		record(sessionId);
		if (this.bridge.last) {
			this.executes.set(sessionId, this.bridge.last);
		}
		return { sessionId, configOptions: [] };
	}

	private emit(sessionId: string, text: string, handlers: PromptHandlers): void {
		const messageId = `${sessionId}-m${++this.messages}`;
		handlers.onText(text);
		handlers.onUpdate?.({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } as never);
	}
}

function textOfParts(parts: readonly Part[]): string {
	return parts.map(part => part.type === 'text' ? part.text : `[${part.type}]`).join('\n');
}
