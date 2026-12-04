/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import type { RunEditWire, RunEventWire, RunPermissionOptionWire, RunReplyWire, RunRequestWire } from '../http/wire';
import { toolResultOf } from './clientTools';
import type { StateAction } from './protocol';

/** A piece of a tool call's result content, as the protocol shapes it. */
export type ResultContent = Record<string, unknown>;

/** Where a translator writes: the chat and turn it belongs to. */
export interface TurnContext {
	readonly chat: string;
	readonly turnId: string;
	/** The run the turn's events come from, once it is known. */
	readonly runId?: string;
	/** The model the turn runs on, when it is known. */
	readonly model?: string;
	/** Applies an action to the chat; the turn id is the caller's to set. */
	apply(action: StateAction): void;
}

/**
 * What the translator hands on. `reply` answers a request of a run; the others are the points where
 * subagent chats, edits and terminals plug in, and each is skipped while it is absent.
 */
export interface TranslatorHooks {
	reply(runId: string, reply: RunReplyWire): void;
	/** The agent reported the size of the context window of the model the turn runs on. */
	usage?(model: string, size: number): void;
	title?(title: string, context: TurnContext): void;
	/** The client that provides the tool of that name, when one is active in the session. */
	clientOf?(toolName: string, context: TurnContext): string | undefined;
	/** Takes a `child` event, or an update that belongs to a subagent (`parentToolCallId`, `subagent`, `hubTool`); true when it has handled the event. */
	childChat?(event: RunEventWire, context: TurnContext): boolean;
	children?: {
		/** What a tool call that started a subagent adds to its result: the link to the subagent's chat. */
		contentFor(toolCallId: string, context: TurnContext): ResultContent[];
		/** The tool call has completed, which ends the turn of the chat its subagent runs in. */
		finish(toolCallId: string, context: TurnContext, error?: string): void;
	};
	edits?: {
		/** An `edit` event, which precedes the update that completes its tool call. */
		record(edit: RunEditWire, context: TurnContext): void;
		/** What the completion of a tool call adds to its result. */
		contentFor(toolCallId: string, context: TurnContext): ResultContent[];
	};
	terminals?: {
		/** A tool call of kind `execute` has started; the content it returns is shown on the call. */
		start(toolCallId: string, update: Record<string, unknown>, context: TurnContext): ResultContent[] | undefined;
		/** The call has finished; the content it returns is part of its result. */
		finish(toolCallId: string, update: Record<string, unknown>, context: TurnContext): ResultContent[] | undefined;
	};
}

type ToolStatus = 'streaming' | 'running' | 'pending' | 'cancelled' | 'done';

interface Tool {
	status: ToolStatus;
	title: string;
	/** The input the client was last told of, as JSON. */
	input?: string;
}

interface Contributor {
	kind: 'client';
	clientId: string;
}

interface Waiting {
	requestId: string;
	options: RunPermissionOptionWire[];
}

// ConfirmationOption.group only tells a client where to put dividers.
const GROUP_APPROVE = 0;
const GROUP_APPROVE_ALWAYS = 1;
const GROUP_DENY = 2;

const stringOf = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;

/** The text of an update's `content` items, joined. */
export function contentText(content: unknown): string {
	if (!Array.isArray(content)) {
		return '';
	}
	return content.map(item => {
		const inner = (item as { content?: { type?: unknown; text?: unknown } } | undefined)?.content;
		return inner?.type === 'text' && typeof inner.text === 'string' ? inner.text : '';
	}).join('');
}

/** Turns the events of one engine turn into the actions of a chat's turn. */
export class TurnTranslator {
	/** The run the events come from; the hooks use it to reply. */
	runId: string | undefined;
	private readonly startedAt = Date.now();
	private readonly tools = new Map<string, Tool>();
	private readonly waiting = new Map<string, Waiting>();
	/** The request of each client tool call that waits for its client's result. */
	private readonly clientCalls = new Map<string, string>();
	/** Client tool calls started from the agent's update, readied when the engine's request for them arrives. */
	private readonly deferred = new Set<string>();
	/** The results of deferred client calls that the client completed (after an early approval, or failed) before the engine's request came. */
	private readonly held = new Map<string, Parameters<typeof toolResultOf>[0]>();
	/** Held results the client sent while its call still streamed; the reducer ignored them, so the call is completed for it. */
	private readonly unsettled = new Set<string>();
	/** The calls that were started with the client as their owner; the reducer fixes an owner at the start. */
	private readonly owned = new Set<string>();
	private part: { kind: 'markdown' | 'reasoning'; id: string } | undefined;
	private cancelled = false;
	private finished = false;
	private readonly context: TurnContext;

	constructor(
		readonly chat: string,
		readonly turnId: string,
		private readonly applyAction: (action: StateAction) => void,
		private readonly hooks: TranslatorHooks,
		model?: string
	) {
		const runId = (): string | undefined => this.runId;
		this.context = { chat, turnId, model, get runId() { return runId(); }, apply: action => this.applyAction(action) };
	}

	/** Whether the tool call waits for a confirmation. */
	isPending(toolCallId: string): boolean {
		return this.waiting.has(toolCallId);
	}

	/** Whether the tool call waits for its client to run it. */
	isClientPending(toolCallId: string): boolean {
		// A deferred call is the client's from its start: it may be approved early and run, or failed by
		// a client that cannot run it, before the engine's request comes.
		const status = this.tools.get(toolCallId)?.status;
		return this.clientCalls.has(toolCallId) || (this.deferred.has(toolCallId) && (status === 'running' || status === 'streaming'));
	}

	/** The reply for the request of a client tool call the client has completed, or `undefined` when none waits. */
	clientResult(toolCallId: string, result: Parameters<typeof toolResultOf>[0]): RunReplyWire | undefined {
		const requestId = this.clientCalls.get(toolCallId);
		if (requestId === undefined) {
			if (this.isClientPending(toolCallId)) {
				this.held.set(toolCallId, result);
				const tool = this.tools.get(toolCallId);
				if (tool?.status === 'streaming') {
					this.unsettled.add(toolCallId);
				}
				if (tool) {
					tool.status = 'done';
				}
			}
			return undefined;
		}
		this.clientCalls.delete(toolCallId);
		const tool = this.tools.get(toolCallId);
		if (tool) {
			tool.status = 'done';
		}
		return { id: requestId, toolResult: toolResultOf(result) };
	}

	event(event: RunEventWire): void {
		if (this.cancelled || this.finished) {
			return;
		}
		switch (event.type) {
			case 'update':
				if ((event.parentToolCallId !== undefined || event.subagent !== undefined || event.hubTool !== undefined) && this.hooks.childChat?.(event, this.context)) {
					return;
				}
				this.update(event.update, event.clientTool, event.toolName);
				break;
			case 'child':
				this.hooks.childChat?.(event, this.context);
				break;
			case 'edit':
				this.hooks.edits?.record(event.edit, this.context);
				break;
			case 'request':
				// A subagent's own tool call is confirmed in the subagent's chat.
				if (event.request.toolCallId !== undefined && this.hooks.childChat?.(event, this.context)) {
					return;
				}
				this.request(event.request);
				break;
			case 'notice':
				this.part = undefined;
				this.emit({ type: 'chat/responsePart', part: { kind: 'systemNotification', content: event.text } } as unknown as StateAction);
				break;
			case 'end':
				this.end();
				break;
			case 'error':
				this.fail(event.message);
				break;
		}
	}

	/** Answers a confirmation: the reply for the request that waits on it, or `undefined` when none does. */
	confirm(toolCallId: string, optionId: string | undefined, approved: boolean): RunReplyWire | undefined {
		const waiting = this.waiting.get(toolCallId);
		if (!waiting) {
			return undefined;
		}
		this.waiting.delete(toolCallId);
		const tool = this.tools.get(toolCallId);
		if (tool) {
			tool.status = approved ? 'running' : 'cancelled';
		}
		const kinds = approved ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
		const matching = waiting.options.filter(option => kinds.includes(option.kind));
		const chosen = matching.find(option => option.optionId === optionId)
			?? kinds.map(kind => matching.find(option => option.kind === kind)).find(option => option !== undefined);
		return { id: waiting.requestId, permission: chosen ? { optionId: chosen.optionId } : { cancelled: true } };
	}

	/** Stops saying anything; the turn was cancelled and the chat has already ended it. */
	cancel(): void {
		this.cancelled = true;
		this.waiting.clear();
		this.clientCalls.clear();
		this.deferred.clear();
		this.held.clear();
		this.unsettled.clear();
	}

	/** Ends the turn as complete, unless it was cancelled or has already ended. */
	end(): void {
		if (this.cancelled || this.finished) {
			return;
		}
		this.finished = true;
		// A client call that never got its request is cancelled by the chat when the turn ends.
		this.deferred.clear();
		this.held.clear();
		this.unsettled.clear();
		this.emit({ type: 'chat/turnComplete', duration: this.duration() } as unknown as StateAction);
	}

	private duration(): number {
		return Date.now() - this.startedAt;
	}

	private emit(action: StateAction): void {
		this.applyAction({ ...action, turnId: this.turnId } as StateAction);
	}

	private fail(message: string): void {
		this.finished = true;
		this.waiting.clear();
		this.clientCalls.clear();
		this.deferred.clear();
		this.held.clear();
		this.unsettled.clear();
		this.emit({ type: 'chat/error', duration: this.duration(), part: { kind: 'error', error: { errorType: 'agent_error', message } } } as unknown as StateAction);
	}

	private update(update: Record<string, unknown>, clientTool?: string, toolName?: string): void {
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
				this.chunk('markdown', update.content);
				break;
			case 'agent_thought_chunk':
				this.chunk('reasoning', update.content);
				break;
			case 'tool_call':
				this.toolCall(update, clientTool, toolName);
				break;
			case 'tool_call_update':
				this.toolCallUpdate(update, clientTool, toolName);
				break;
			case 'usage_update':
				this.usage(update);
				break;
			case 'session_info_update': {
				const title = stringOf(update.title)?.trim();
				if (title) {
					this.hooks.title?.(title, this.context);
				}
				break;
			}
		}
	}

	private usage(update: Record<string, unknown>): void {
		const { used, size } = update;
		const model = this.context.model;
		if (model === undefined || typeof used !== 'number' || typeof size !== 'number') {
			return;
		}
		this.emit({ type: 'chat/usage', usage: { inputTokens: used, outputTokens: 0, model } } as unknown as StateAction);
		this.hooks.usage?.(model, size);
	}

	private chunk(kind: 'markdown' | 'reasoning', content: unknown): void {
		const { type, text } = (content ?? {}) as { type?: unknown; text?: unknown };
		if (type !== 'text' || typeof text !== 'string') {
			return;
		}
		if (this.part?.kind !== kind) {
			this.part = { kind, id: randomUUID() };
			this.emit({ type: 'chat/responsePart', part: { kind, id: this.part.id, content: '' } } as unknown as StateAction);
		}
		this.emit({ type: kind === 'markdown' ? 'chat/delta' : 'chat/reasoning', partId: this.part.id, content: text } as unknown as StateAction);
	}

	private start(toolCallId: string, title: string | undefined, kind: string | undefined, contributor?: Contributor, toolName?: string): Tool {
		const name = toolName ?? title ?? kind ?? toolCallId;
		const tool: Tool = { status: 'streaming', title: title ?? name };
		this.tools.set(toolCallId, tool);
		if (contributor) {
			this.owned.add(toolCallId);
		}
		this.part = undefined;
		this.emit({ type: 'chat/toolCallStart', toolCallId, toolName: name, displayName: tool.title, ...(contributor ? { contributor } : {}) } as unknown as StateAction);
		return tool;
	}

	private ready(toolCallId: string, tool: Tool, input: unknown, contributor?: Contributor): void {
		tool.status = 'running';
		tool.input = JSON.stringify(input ?? {});
		this.emit({
			type: 'chat/toolCallReady', toolCallId, invocationMessage: tool.title,
			toolInput: tool.input, confirmed: 'not-needed', ...(contributor ? { contributor } : {}),
		} as unknown as StateAction);
	}

	private contributorOf(toolName: string): Contributor | undefined {
		const clientId = this.hooks.clientOf?.(toolName, this.context);
		return clientId === undefined ? undefined : { kind: 'client', clientId };
	}

	/** Starts and readies the call of an agent's update; a shell command also gets its terminal. */
	private open(toolCallId: string, update: Record<string, unknown>, clientTool?: string, toolName?: string): Tool {
		const contributor = clientTool === undefined ? undefined : this.contributorOf(clientTool);
		if (contributor) {
			// Client execution is owned from the start; the client runs the call once it is ready, when the engine's request arrives.
			this.deferred.add(toolCallId);
			// The client finds the tool it runs by this name, so it is the client's own name of the tool, not the agent's.
			return this.start(toolCallId, stringOf(update.title), stringOf(update.kind), contributor, clientTool);
		}
		const tool = this.start(toolCallId, stringOf(update.title), stringOf(update.kind), undefined, toolName);
		this.ready(toolCallId, tool, update.rawInput);
		this.changeContent(toolCallId, [
			...(update.kind === 'execute' ? this.hooks.terminals?.start(toolCallId, update, this.context) ?? [] : []),
			...(this.hooks.children?.contentFor(toolCallId, this.context) ?? []),
		]);
		return tool;
	}

	private toolCall(update: Record<string, unknown>, clientTool?: string, toolName?: string): void {
		const toolCallId = stringOf(update.toolCallId);
		if (toolCallId !== undefined && !this.tools.has(toolCallId)) {
			this.open(toolCallId, update, clientTool, toolName);
		}
	}

	private toolCallUpdate(update: Record<string, unknown>, clientTool?: string, toolName?: string): void {
		const toolCallId = stringOf(update.toolCallId);
		if (toolCallId === undefined) {
			return;
		}
		const tool = this.tools.get(toolCallId) ?? this.open(toolCallId, update, clientTool, toolName);
		if (tool.status === 'cancelled' || tool.status === 'done') {
			return;
		}
		if (this.deferred.has(toolCallId) || this.clientCalls.has(toolCallId)) {
			// The client runs this call and completes it; what the agent reports of it is not the result.
			return;
		}
		this.showLateInput(toolCallId, tool, update.rawInput);
		if (update.status === 'completed' || update.status === 'failed') {
			tool.status = 'done';
			const text = contentText(update.content);
			const content: ResultContent[] = [
				...(text === '' ? [] : [{ type: 'text', text }]),
				...(this.hooks.edits?.contentFor(toolCallId, this.context) ?? []),
				...(this.hooks.terminals?.finish(toolCallId, update, this.context) ?? []),
				...(this.hooks.children?.contentFor(toolCallId, this.context) ?? []),
			];
			this.emit({
				type: 'chat/toolCallComplete', toolCallId,
				result: { success: update.status === 'completed', pastTenseMessage: tool.title, content },
			} as unknown as StateAction);
			this.hooks.children?.finish(toolCallId, this.context, update.status === 'failed' ? text || 'The subagent failed.' : undefined);
		} else if (tool.status === 'running') {
			const text = contentText(update.content);
			// The content replaces what the call shows, so the link to a subagent's chat is kept in it.
			this.changeContent(toolCallId, text === '' ? undefined : [{ type: 'text', text }, ...(this.hooks.children?.contentFor(toolCallId, this.context) ?? [])]);
		}
	}

	/**
	 * An agent often starts a call with an empty input and sends the real one in a later update.
	 * The protocol lets a running call be readied again, which replaces its input.
	 */
	private showLateInput(toolCallId: string, tool: Tool, rawInput: unknown): void {
		const input = JSON.stringify(rawInput ?? {});
		if (tool.status !== 'running' || input === '{}' || input === tool.input) {
			return;
		}
		this.ready(toolCallId, tool, rawInput);
	}

	private changeContent(toolCallId: string, content: ResultContent[] | undefined): void {
		if (content && content.length > 0) {
			this.emit({ type: 'chat/toolCallContentChanged', toolCallId, content } as unknown as StateAction);
		}
	}

	private request(request: RunRequestWire): void {
		if (request.kind === 'client_tool_call') {
			this.clientRequest(request);
		} else {
			this.permissionRequest(request);
		}
	}

	private clientRequest(request: Extract<RunRequestWire, { kind: 'client_tool_call' }>): void {
		const named = request.toolCallId ?? `client-${request.id}`;
		const held = this.held.get(named);
		if (held !== undefined) {
			// The client has already run this call, so the engine gets the result now.
			this.held.delete(named);
			this.deferred.delete(named);
			const tool = this.tools.get(named);
			if (this.unsettled.delete(named) && tool) {
				this.ready(named, tool, request.input);
				tool.status = 'done';
				this.emit({ type: 'chat/toolCallComplete', toolCallId: named, result: { pastTenseMessage: tool.title, ...held } } as unknown as StateAction);
			}
			if (this.runId !== undefined) {
				this.hooks.reply(this.runId, { id: request.id, toolResult: toolResultOf(held) });
			}
			return;
		}
		const matched = this.deferred.has(named) || this.owned.has(named);
		// The reducer fixes a call's owner at its start, so an agent call opened without one cannot be handed to the client.
		const toolCallId = this.tools.has(named) && !matched ? `client-${request.id}` : named;
		const known = this.tools.get(toolCallId);
		const contributor = this.contributorOf(request.name);
		const tool = known ?? this.start(toolCallId, request.name, undefined, contributor);
		if (tool.status === 'done' || tool.status === 'cancelled' || this.clientCalls.has(toolCallId)) {
			// Nobody will run this call, so the engine is told instead of left waiting.
			if (this.runId !== undefined) {
				this.hooks.reply(this.runId, { id: request.id, toolResult: { content: [], isError: true } });
			}
			return;
		}
		this.deferred.delete(toolCallId);
		this.clientCalls.set(toolCallId, request.id);
		if (tool.status === 'streaming') {
			this.ready(toolCallId, tool, request.input, known === undefined ? contributor : undefined);
		}
	}

	private permissionRequest(request: Extract<RunRequestWire, { kind: 'permission' }>): void {
		const toolCallId = request.toolCallId ?? `permission-${request.id}`;
		const tool = this.tools.get(toolCallId) ?? this.start(toolCallId, request.title, undefined);
		tool.status = 'pending';
		this.waiting.set(toolCallId, { requestId: request.id, options: request.options });
		this.emit({
			type: 'chat/toolCallReady', toolCallId, invocationMessage: request.title, confirmationTitle: request.title,
			...(request.detail === undefined ? {} : { toolInput: request.detail }),
			options: request.options.map(option => ({
				id: option.optionId, label: option.name,
				kind: option.kind.startsWith('allow') ? 'approve' : 'deny',
				group: option.kind === 'allow_once' ? GROUP_APPROVE : option.kind === 'allow_always' ? GROUP_APPROVE_ALWAYS : GROUP_DENY,
			})),
		} as unknown as StateAction);
	}
}
