/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import type { RunEventWire } from '../http/wire';
import type { ChatState, StateAction } from './protocol';
import { TurnTranslator, type ResultContent, type TranslatorHooks, type TurnContext } from './turns';

// SessionStatus.InProgress, a const enum in the package.
const STATUS_IN_PROGRESS = 8;
const DEFAULT_TITLE = 'Subagent';
// ChatInteractivity.ReadOnly, a const enum in the package.
const READ_ONLY = 'read-only';

/** What is known of a subagent when its chat is made. */
export interface ChildInfo {
	name?: string;
	model?: string;
	reasoningEffort?: string;
	/** The run of a hub subagent, which answers its requests. */
	agentId?: string;
	/** The `description` of the call that started it. */
	description?: string;
	/** The `prompt` of the call that started it, shown as the message of the chat's first turn. */
	prompt?: string;
	/** The agent runs it inside its own run, so the host cannot stop it alone. */
	native?: boolean;
}

/** What the chats of subagents need of the rest of the host. */
export interface ChildDeps {
	/** What the translators of the child chats hand on; it includes these hooks, so subagents may have subagents. */
	hooks(): TranslatorHooks;
	stateOf(chat: string): ChatState | undefined;
	/** Registers a new chat with the session of `parentChat`. */
	add(parentChat: string, chat: ChatState): void;
	apply(chat: string, action: StateAction): void;
	/** Updates the summary a session keeps of a child chat. */
	summary(chat: string, changes: Record<string, unknown>): void;
	/** A turn of a child chat is over. */
	ended?(chat: string): void;
}

interface Child {
	readonly chat: string;
	readonly parentChat: string;
	readonly toolCallId: string;
	readonly block: ResultContent;
	/** A native subagent's turn lasts as long as the tool call that started it. */
	native: boolean;
	/** The client stopped it; its events are dropped until a follow-up starts its next turn. */
	stopped: boolean;
	agentId: string | undefined;
	/** The run of the parent turn, which a native subagent's requests are answered on. */
	parentRunId?: string;
	translator: TurnTranslator | undefined;
	turns: number;
}

const stringOf = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;

const keyOf = (parentChat: string, toolCallId: string): string => `${parentChat}\n${toolCallId}`;

/** A model the agent names on its own, as the hub names it: under the account of the parent's model. */
function hubModelOf(model: string | undefined, parentModel: string | undefined): string | undefined {
	const slash = parentModel?.indexOf('/') ?? -1;
	return model === undefined || model.includes('/') || slash <= 0 ? model : `${(parentModel as string).slice(0, slash)}/${model}`;
}

/** The model and effort a `config_option_update` sets, by the categories ACP gives its options. */
function configOf(update: Record<string, unknown>, parentModel: string | undefined): ChildInfo {
	const options = Array.isArray(update.configOptions) ? update.configOptions as Array<Record<string, unknown>> : [];
	const valueOf = (category: string): string | undefined => stringOf(options.find(option => option.category === category)?.currentValue);
	return { model: hubModelOf(valueOf('model'), parentModel), reasoningEffort: valueOf('thought_level') };
}

/** The chats of the subagents of a session's chats: a hub child run, or an agent's own subagent, each in a chat of its own. */
export class ChildChats {
	private readonly byKey = new Map<string, Child>();
	private readonly byChat = new Map<string, Child>();
	private readonly infos = new Map<string, ChildInfo>();
	/** The child that owns each tool call a native subagent made, by the parent chat and the call's id. */
	private readonly inner = new Map<string, Child>();
	/** The next message `write_agent` sends to a subagent, by its run. */
	private readonly followUps = new Map<string, string>();

	/** The parts of the translators' hooks that subagents fill in. */
	readonly hooks: Pick<TranslatorHooks, 'childChat' | 'children'> = {
		childChat: (event, context) => this.handle(event, context),
		children: {
			contentFor: (toolCallId, context) => {
				const child = this.byKey.get(keyOf(context.chat, toolCallId));
				return child ? [child.block] : [];
			},
			finish: (toolCallId, context, error) => {
				const child = this.byKey.get(keyOf(context.chat, toolCallId));
				if (child?.native) {
					this.beginSilent(child);
					this.close(child, translator => error === undefined ? translator.end() : translator.event({ type: 'error', message: error }));
				}
			},
		},
	};

	constructor(private readonly deps: ChildDeps) { }

	/** The chat of the subagent that a tool call of `parentChat` started; it is made on first use. */
	chatFor(parentChat: string, parentToolCallId: string, info: ChildInfo): string {
		const key = keyOf(parentChat, parentToolCallId);
		const known = this.byKey.get(key);
		this.learn(key, info);
		if (known) {
			return known.chat;
		}
		const merged = this.infos.get(key) ?? {};
		const title = merged.name ?? DEFAULT_TITLE;
		const resource = `ahp-chat:/${randomUUID()}`;
		const parent = this.deps.stateOf(parentChat);
		const block: ResultContent = {
			type: 'subagent', resource, title,
			...(merged.name === undefined ? {} : { agentName: merged.name }),
			...(merged.description === undefined ? {} : { description: merged.description }),
		};
		const chat = {
			resource, title, status: STATUS_IN_PROGRESS, modifiedAt: new Date().toISOString(),
			origin: { kind: 'tool', chat: parentChat, toolCallId: parentToolCallId },
			interactivity: READ_ONLY,
			turns: [], ...(parent?.workingDirectories === undefined ? {} : { workingDirectories: parent.workingDirectories }),
		} as unknown as ChatState;
		const child: Child = { chat: resource, parentChat, toolCallId: parentToolCallId, block, native: merged.native === true, stopped: false, agentId: undefined, translator: undefined, turns: 0 };
		this.byKey.set(key, child);
		this.byChat.set(resource, child);
		this.deps.add(parentChat, chat);
		const turnId = parent?.activeTurn?.id;
		// A call that has not started yet gets the link when it does.
		if (turnId !== undefined && this.hasCall(parent, parentToolCallId)) {
			this.deps.apply(parentChat, { type: 'chat/toolCallContentChanged', turnId, toolCallId: parentToolCallId, content: [block] } as unknown as StateAction);
		}
		return resource;
	}

	/** Whether the chat is a subagent's. */
	owns(chat: string): boolean {
		return this.byChat.has(chat);
	}

	/** Whether the chat is of a subagent that the agent runs inside its own run. */
	isNative(chat: string): boolean {
		return this.byChat.get(chat)?.native === true;
	}

	/** The translator of the turn a child chat is running, or `undefined` when it has none. */
	translatorFor(chat: string): TurnTranslator | undefined {
		return this.byChat.get(chat)?.translator;
	}

	/** Ends the turns the children of `parentChat` still have open. */
	release(parentChat: string): void {
		for (const child of [...this.byChat.values()]) {
			if (child.parentChat === parentChat) {
				if (child.native) {
					this.beginSilent(child);
				}
				this.close(child, translator => translator.end());
				this.release(child.chat);
			}
		}
	}

	/** The client cancelled the turn of a child chat; what the child says from here on is dropped. */
	cancelled(chat: string): void {
		const child = this.byChat.get(chat);
		if (child) {
			child.stopped = true;
			if (child.agentId !== undefined) {
				this.followUps.delete(child.agentId);
			}
			this.close(child, translator => translator.cancel());
		}
	}

	/** Forgets chats that are gone with their session. */
	forget(chats: readonly string[]): void {
		for (const chat of chats) {
			const child = this.byChat.get(chat);
			if (child) {
				this.close(child, translator => translator.cancel());
				this.byChat.delete(chat);
				this.byKey.delete(keyOf(child.parentChat, child.toolCallId));
				this.infos.delete(keyOf(child.parentChat, child.toolCallId));
				for (const [key, owner] of this.inner) {
					if (owner === child) {
						this.inner.delete(key);
					}
				}
			}
		}
	}

	private handle(event: RunEventWire, context: TurnContext): boolean {
		if (event.type === 'child') {
			const chat = this.chatFor(context.chat, event.toolCallId ?? event.agentId, { agentId: event.agentId });
			const child = this.byChat.get(chat) as Child;
			child.agentId = event.agentId;
			this.feed(child, event.event);
			return true;
		}
		if (event.type === 'request') {
			const toolCallId = event.request.toolCallId;
			const owner = toolCallId === undefined ? undefined : this.inner.get(keyOf(context.chat, toolCallId));
			if (!owner?.translator) {
				return false;
			}
			owner.translator.event(event);
			return true;
		}
		if (event.type !== 'update') {
			return false;
		}
		if (event.parentToolCallId === undefined) {
			this.note(event, context);
			return false;
		}
		const owner = this.inner.get(keyOf(context.chat, event.parentToolCallId));
		if (owner?.translator) {
			owner.translator.event(event);
			return true;
		}
		const chat = this.chatFor(context.chat, event.parentToolCallId, {});
		const child = this.byChat.get(chat) as Child;
		child.native = true;
		child.parentRunId = context.runId;
		if (event.update.sessionUpdate === 'config_option_update') {
			// The model and effort the agent runs the subagent on, which its turn names when it starts.
			if (!child.translator) {
				this.learn(keyOf(context.chat, event.parentToolCallId), configOf(event.update, context.model));
			}
			return true;
		}
		const innerCall = stringOf(event.update.toolCallId);
		if (innerCall !== undefined) {
			this.inner.set(keyOf(context.chat, innerCall), child);
		}
		// The update goes on as the child's own, so it is not sent on again.
		const own: RunEventWire = {
			type: 'update', update: event.update,
			...(event.toolName === undefined ? {} : { toolName: event.toolName }),
			...(event.clientTool === undefined ? {} : { clientTool: event.clientTool }),
			...(event.hubTool === undefined ? {} : { hubTool: event.hubTool }),
			...(event.subagent === undefined ? {} : { subagent: event.subagent }),
		};
		this.feed(child, own);
		return true;
	}

	/** What the updates of a tool call that starts a subagent, or sends it a message, tell of it. */
	private note(event: Extract<RunEventWire, { type: 'update' }>, context: TurnContext): void {
		const { update } = event;
		const input = (typeof update.rawInput === 'object' && update.rawInput !== null ? update.rawInput : {}) as Record<string, unknown>;
		if (event.hubTool === 'write_agent') {
			const agent = stringOf(input.agent_id);
			const message = stringOf(input.message);
			if (agent !== undefined && message !== undefined) {
				this.followUps.set(agent, message);
			}
		}
		const toolCallId = stringOf(update.toolCallId);
		if (toolCallId !== undefined && (event.subagent !== undefined || event.hubTool === 'task')) {
			const native = event.subagent !== undefined && event.hubTool === undefined;
			const model = event.subagent?.model ?? stringOf(input.model) ?? (event.hubTool === 'task' ? context.model : undefined);
			const info: ChildInfo = {
				name: event.subagent?.name ?? stringOf(input.name), model: native ? hubModelOf(model, context.model) : model,
				reasoningEffort: event.subagent?.reasoningEffort ?? stringOf(input.reasoning_effort),
				description: stringOf(input.description) ?? event.subagent?.task, prompt: event.subagent?.task ?? stringOf(input.prompt),
				native: native ? true : undefined,
			};
			// The chat exists from the start of the call, so a call that completes before its subagent speaks still links to it.
			// Its turn starts with the subagent's first output, by when the call has said what it runs.
			const chat = this.chatFor(context.chat, toolCallId, info);
			const child = this.byChat.get(chat) as Child;
			if (child.native) {
				child.parentRunId = context.runId;
			}
		}
	}

	private hasCall(chat: ChatState | undefined, toolCallId: string): boolean {
		const parts = (chat?.activeTurn as { responseParts?: Array<{ kind: string; toolCall?: { toolCallId: string } }> } | undefined)?.responseParts ?? [];
		return parts.some(part => part.kind === 'toolCall' && part.toolCall?.toolCallId === toolCallId);
	}

	private learn(key: string, info: ChildInfo): void {
		const known = this.infos.get(key) ?? {};
		for (const [field, value] of Object.entries(info)) {
			if (value !== undefined) {
				(known as Record<string, unknown>)[field] = value;
			}
		}
		this.infos.set(key, known);
	}

	private feed(child: Child, event: RunEventWire): void {
		if (child.stopped) {
			// Only a message the parent sends it starts the next turn of a subagent that was stopped.
			if (child.agentId === undefined || !this.followUps.has(child.agentId)) {
				return;
			}
			child.stopped = false;
		}
		if (event.type === 'end' || event.type === 'error') {
			// A child that has no turn open has nothing to end.
			this.close(child, translator => translator.event(event));
			return;
		}
		(child.translator ?? this.begin(child)).event(event);
	}

	private close(child: Child, finish: (translator: TurnTranslator) => void): void {
		const { translator } = child;
		if (translator) {
			child.translator = undefined;
			finish(translator);
			this.syncSummary(child);
			this.deps.ended?.(child.chat);
		}
	}

	/** The session's summary of a child chat follows the chat's own status. */
	private syncSummary(child: Child): void {
		const state = this.deps.stateOf(child.chat);
		if (state) {
			this.deps.summary(child.chat, { status: state.status, modifiedAt: state.modifiedAt ?? new Date().toISOString() });
		}
	}

	/** Starts the one turn of a native subagent that ends without having said anything. */
	private beginSilent(child: Child): void {
		if (!child.translator && child.turns === 0 && !child.stopped) {
			this.begin(child);
		}
	}

	private begin(child: Child): TurnTranslator {
		const info = this.infos.get(keyOf(child.parentChat, child.toolCallId)) ?? {};
		const followUp = child.agentId === undefined ? undefined : this.followUps.get(child.agentId);
		if (child.agentId !== undefined) {
			this.followUps.delete(child.agentId);
		}
		const text = followUp ?? (child.turns === 0 ? info.prompt : undefined) ?? '';
		child.turns++;
		const turnId = randomUUID();
		const model = info.model === undefined ? undefined : { id: info.model, ...(info.reasoningEffort === undefined ? {} : { config: { thinkingLevel: info.reasoningEffort } }) };
		this.deps.apply(child.chat, {
			type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message: { text, origin: { kind: 'tool' }, ...(model === undefined ? {} : { model }) },
		} as unknown as StateAction);
		const translator = new TurnTranslator(child.chat, turnId, action => this.deps.apply(child.chat, action), this.deps.hooks(), info.model);
		translator.runId = child.agentId ?? child.parentRunId;
		child.translator = translator;
		this.syncSummary(child);
		return translator;
	}
}
