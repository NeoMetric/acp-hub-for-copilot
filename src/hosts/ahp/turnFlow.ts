/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RunError, type RunService } from '../../engine/agentRuns/RunService';
import { RUN_CLOSED_CODE } from '../http/wire';
import type { ChannelStore } from './channels';
import { ChildChats } from './children';
import { activeToolsOf, clientToolsOf, ownerOfTool } from './clientTools';
import { EditRecorder } from './edits';
import { handoffOf } from './handoff';
import { promptOf } from './promptOf';
import type { ChatState, Message, SessionState, StateAction } from './protocol';
import type { ClientActionEvent, Sessions } from './sessions';
import { TerminalRecorder } from './terminals';
import { TurnTranslator, type TranslatorHooks } from './turns';

type Log = (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => void;

const TURN_RUNNING = 'A turn is already running.';
const CHILD_READ_ONLY = 'A subagent chat is read-only.';
const CHILD_UNSTOPPABLE = 'A subagent that the agent runs itself cannot be stopped from here.';
const NO_CONFIRMATION = 'No confirmation is waiting for this tool call.';
const NO_CLIENT_TOOL = 'No client tool call is waiting for this tool call.';
const STARTS_FRESH = 'The agent starts this turn without the earlier conversation.';
const TITLE_LENGTH = 60;

interface Flow {
	readonly turnId: string;
	readonly translator: TurnTranslator;
	readonly controller: AbortController;
	runId: string | undefined;
	cancelled: boolean;
	/** Settles, and never rejects, when the turn has ended and the engine has let go of its run. */
	done: Promise<void>;
}

/** What a client's action carries, as far as the turn flow reads it. */
interface TurnAction {
	turnId: string;
	message: Message;
	toolCallId: string;
	approved: boolean;
	selectedOptionId?: string;
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Runs the chats' turns through the engine: a client's turn becomes a run's prompt, and the run's events become the turn's actions. */
export class TurnFlow {
	/** What the translators hand on; the part that adds subagent chats sets its `childChat` here. */
	readonly translatorHooks: TranslatorHooks;
	private readonly flows = new Map<string, Flow>();
	private readonly terminals: TerminalRecorder;
	private readonly edits: EditRecorder;
	private readonly children: ChildChats;
	/** The chat each top-level run answers, kept after its turns so a title the agent sends later still finds it. */
	private readonly runChats = new Map<string, string>();
	/** The session whose plugins a session without a client of its own opens its runs with; kept in memory only. */
	private readonly inheritedPlugins = new Map<string, string>();
	private readonly stopTitles: () => void;

	constructor(
		private readonly sessions: Sessions,
		private readonly channels: ChannelStore,
		private readonly runs: RunService,
		private readonly log: Log,
		usage?: TranslatorHooks['usage']
	) {
		this.terminals = new TerminalRecorder(channels, sessions);
		this.edits = new EditRecorder(sessions);
		this.children = new ChildChats({
			hooks: () => this.translatorHooks,
			stateOf: chat => this.channels.state<ChatState>(chat),
			add: (parent, chat) => { this.sessions.addChat(parent, chat); },
			apply: (chat, action) => { this.apply(chat, action); },
			summary: (chat, changes) => {
				const session = this.sessions.sessionOf(chat);
				if (session !== undefined) {
					this.apply(session, { type: 'session/chatUpdated', chat, changes } as unknown as StateAction);
				}
			},
			ended: chat => { this.terminals.release(chat); this.edits.release(chat); },
		});
		this.translatorHooks = {
			reply: (runId, reply) => { this.runs.reply(runId, reply); },
			usage,
			title: (title, context) => { this.titleChat(context.chat, title); },
			clientOf: (name, context) => ownerOfTool(this.sessionStateOf(context.chat), name),
			terminals: this.terminals,
			edits: this.edits,
			...this.children.hooks,
		};
		this.stopTitles = this.runs.onTitle((runId, title) => {
			const chat = this.runChats.get(runId);
			if (chat !== undefined) {
				this.titleChat(chat, title);
			}
		});
	}

	/** Names the session and its default chat after the agent's title; the title of any other chat leaves both alone. */
	titleChat(chat: string, title: string): void {
		const state = this.sessionStateOf(chat);
		const session = this.sessions.sessionOf(chat);
		if (session === undefined || state?.defaultChat !== chat) {
			return;
		}
		if (state.title !== title) {
			this.apply(session, { type: 'session/titleChanged', title } as StateAction);
		}
		this.renameChat(session, chat, title);
	}

	/** Renames a chat on request: its own state and its summary, and the session too when it is the default chat. */
	retitle(chat: string, title: string): void {
		const session = this.sessions.sessionOf(chat);
		if (session === undefined) {
			return;
		}
		if (this.sessionStateOf(chat)?.defaultChat === chat) {
			this.titleChat(chat, title);
		} else {
			this.renameChat(session, chat, title);
		}
	}

	/** Gives a chat a title in both places a client reads it: the chat's own state and its summary in the session. */
	private renameChat(session: string, chat: string, title: string): void {
		// The protocol has no chat action for a title; the summary change announces it, and the session is saved after it.
		this.channels.update<ChatState>(chat, state => state.title === title ? state : { ...state, title });
		if (this.channels.state<SessionState>(session)?.chats.find(summary => summary.resource === chat)?.title !== title) {
			this.apply(session, { type: 'session/chatUpdated', chat, changes: { title } } as unknown as StateAction);
		}
	}

	/** The turn of a chat that is running now, and the run that answers its requests. */
	private active(chat: string): { translator: TurnTranslator; runId: string | undefined } | undefined {
		const flow = this.flows.get(chat);
		if (flow) {
			return { translator: flow.translator, runId: flow.runId };
		}
		const translator = this.children.translatorFor(chat);
		return translator && { translator, runId: translator.runId };
	}

	private sessionStateOf(chat: string): SessionState | undefined {
		const session = this.sessions.sessionOf(chat);
		return session === undefined ? undefined : this.channels.state<SessionState>(session);
	}

	/** Takes over the sessions' turn hooks. */
	install(): void {
		const { hooks } = this.sessions;
		hooks.check = event => this.check(event);
		hooks.onTurnStarted = event => this.started(event);
		hooks.onTurnCancelled = event => this.cancelled(event);
		hooks.onConfirmed = event => this.confirmed(event);
		hooks.onClientToolComplete = event => this.clientToolCompleted(event);
		hooks.onPendingMessageSet = event => {
			// Only a queued message starts a turn; a steering message is left alone.
			if (event.action.type === 'chat/pendingMessageSet' && event.action.kind === 'queued') {
				this.consumeQueued(event.chat);
			}
		};
		hooks.onSessionDisposed = (session, chats) => {
			this.inheritedPlugins.delete(session);
			this.disposed(chats);
		};
		hooks.onChatCreated = (_session, chat, initialMessage) => {
			if (initialMessage) {
				this.startTurn(chat, initialMessage);
			}
		};
	}

	/** Has the session open its runs with the plugins of `from`'s clients, for as long as it has no client of its own. */
	inheritPlugins(session: string, from: string): void {
		this.inheritedPlugins.set(session, from);
	}

	/** The chat a top-level run answers. */
	chatOfRun(runId: string): string | undefined {
		return this.runChats.get(runId);
	}

	/** Starts a turn on the chat as the server, and runs it like a client's; the turn's id, or nothing when the chat is unknown, read-only or busy. */
	startTurn(chat: string, message: Message, queuedMessageId?: string): string | undefined {
		const session = this.sessions.sessionOf(chat);
		const state = this.channels.state<ChatState>(chat);
		if (session === undefined || !state || state.interactivity === 'read-only' || state.activeTurn) {
			return undefined;
		}
		const turnId = randomUUID();
		const action = {
			type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message,
			...(queuedMessageId === undefined ? {} : { queuedMessageId }),
		} as unknown as StateAction;
		try {
			this.channels.apply(chat, action);
		} catch (error) {
			this.log(`Could not start a turn on ${chat}: ${errorText(error)}`, 'debug');
			return undefined;
		}
		try {
			this.started({ chat, session, action } as unknown as ClientActionEvent).catch((error: unknown) => this.log(`The turn ${turnId} failed to run: ${errorText(error)}`, 'debug'));
		} catch (error) {
			this.log(`The turn ${turnId} failed to start: ${errorText(error)}`, 'debug');
		}
		return turnId;
	}

	/** Queues the message on the chat; it starts at once when the chat is idle, else after the running turn completes. */
	queue(chat: string, message: Message): { id: string } {
		const id = randomUUID();
		this.apply(chat, { type: 'chat/pendingMessageSet', kind: 'queued', id, message } as unknown as StateAction);
		this.consumeQueued(chat);
		return { id };
	}

	/** Starts the chat's first queued message when nothing else is running on it. */
	consumeQueued(chat: string): void {
		const state = this.channels.state<ChatState>(chat);
		// An entry without a kind is a queued one; steering entries sit in the same list and are never started.
		const first = state?.queuedMessages?.find(entry => (entry.kind ?? 'queued') === 'queued');
		if (!state || !first || this.flows.has(chat) || state.activeTurn || state.interactivity === 'read-only') {
			return;
		}
		this.startTurn(chat, first.message, first.id);
	}

	/** Stops every running turn; the host is going away. */
	dispose(): void {
		this.stopTitles();
		for (const flow of this.flows.values()) {
			flow.cancelled = true;
			flow.translator.cancel();
			flow.controller.abort();
		}
	}

	private check(event: Omit<ClientActionEvent, 'envelope'>): string | undefined {
		const action = event.action as unknown as TurnAction;
		switch (event.action.type) {
			case 'chat/turnStarted':
				if (this.channels.state<ChatState>(event.chat)?.interactivity === 'read-only') {
					return CHILD_READ_ONLY;
				}
				return this.channels.state<ChatState>(event.chat)?.activeTurn ? TURN_RUNNING : undefined;
			case 'chat/turnCancelled':
				if (this.children.isNative(event.chat)) {
					return CHILD_UNSTOPPABLE;
				}
			return this.channels.state<ChatState>(event.chat)?.interactivity === 'read-only' && !this.children.owns(event.chat) ? CHILD_READ_ONLY : undefined;
			case 'chat/toolCallConfirmed': {
				const active = this.active(event.chat);
				return active && active.translator.turnId === action.turnId && active.translator.isPending(action.toolCallId) ? undefined : NO_CONFIRMATION;
			}
			case 'chat/toolCallComplete': {
				const active = this.active(event.chat);
				return active && active.translator.turnId === action.turnId && active.translator.isClientPending(action.toolCallId) ? undefined : NO_CLIENT_TOOL;
			}
			default:
				return undefined;
		}
	}

	private confirmed(event: ClientActionEvent): void {
		const action = event.action as unknown as TurnAction;
		const active = this.active(event.chat);
		const reply = active?.translator.confirm(action.toolCallId, action.selectedOptionId, action.approved);
		if (active?.runId !== undefined && reply) {
			this.runs.reply(active.runId, reply);
		}
	}

	private clientToolCompleted(event: ClientActionEvent): void {
		const { toolCallId, result } = event.action as unknown as TurnAction & { result: Parameters<TurnTranslator['clientResult']>[1] };
		const active = this.active(event.chat);
		const reply = active?.translator.clientResult(toolCallId, result);
		if (active?.runId !== undefined && reply) {
			this.runs.reply(active.runId, reply);
		}
	}

	private cancelled(event: ClientActionEvent): void {
		const flow = this.flows.get(event.chat);
		const { turnId } = event.action as unknown as TurnAction;
		if (!flow) {
			const child = this.children.translatorFor(event.chat);
			if (child?.turnId === turnId) {
				this.children.cancelled(event.chat);
				if (child.runId !== undefined) {
					this.runs.cancel(child.runId);
				}
			}
			return;
		}
		if (flow.turnId !== turnId) {
			return;
		}
		flow.cancelled = true;
		flow.translator.cancel();
		if (flow.runId !== undefined) {
			this.runs.cancel(flow.runId);
		}
	}

	private disposed(chats: readonly string[]): void {
		this.children.forget(chats);
		for (const [runId, chat] of this.runChats) {
			if (chats.includes(chat)) {
				this.runChats.delete(runId);
			}
		}
		for (const chat of chats) {
			const flow = this.flows.get(chat);
			if (flow) {
				flow.cancelled = true;
				flow.translator.cancel();
				flow.controller.abort();
				this.flows.delete(chat);
			}
		}
	}

	private started(event: ClientActionEvent): Promise<void> {
		const { chat, session } = event;
		const { turnId, message } = event.action as unknown as TurnAction;
		const previous = this.flows.get(chat);
		const model = message.model?.id ?? this.runs.models()[0]?.id;
		const translator = new TurnTranslator(chat, turnId, action => this.apply(chat, action), this.translatorHooks, model);
		const flow: Flow = { turnId, translator, controller: new AbortController(), runId: undefined, cancelled: false, done: Promise.resolve() };
		this.flows.set(chat, flow);
		const first = (this.channels.state<ChatState>(chat)?.turns.length ?? 0) === 0;
		if (first && this.sessionStateOf(chat)?.defaultChat === chat) {
			this.titleFrom(session, chat, message);
		}
		flow.done = this.drive(flow, event, previous?.done);
		return flow.done;
	}

	private apply(chat: string, action: StateAction): void {
		try {
			this.channels.apply(chat, action);
		} catch (error) {
			this.log(`Could not apply ${action.type} to ${chat}: ${errorText(error)}`, 'debug');
		}
	}

	private titleFrom(session: string, chat: string, message: Message): void {
		try {
			const title = message.text.slice(0, TITLE_LENGTH).trim();
			if (title !== '' && this.channels.has(session)) {
				this.channels.apply(session, { type: 'session/titleChanged', title } as StateAction);
				this.renameChat(session, chat, title);
			}
		} catch (error) {
			this.log(`Could not title the session ${session}: ${errorText(error)}`, 'debug');
		}
	}

	private async drive(flow: Flow, event: ClientActionEvent, previous: Promise<void> | undefined): Promise<void> {
		const { chat, session } = event;
		const { message } = event.action as unknown as TurnAction;
		let ended = false;
		try {
			// A cancelled turn may still be letting go of its run.
			await previous;
			if (flow.cancelled) {
				return;
			}
			const run = await this.begin(flow, chat, session, message);
			flow.runId = run.runId;
			this.runChats.set(run.runId, chat);
			flow.translator.runId = run.runId;
			const finished = run.start();
			if (flow.cancelled) {
				this.runs.cancel(run.runId);
			}
			await finished;
			flow.translator.end();
			ended = !flow.cancelled;
		} catch (error) {
			this.log(`The turn ${flow.turnId} failed: ${errorText(error)}`, 'debug');
			flow.translator.event({ type: 'error', message: errorText(error) });
		} finally {
			// A subagent's turn may be left open when the parent's turn is cancelled or fails.
			this.children.release(chat);
			this.terminals.release(chat);
			this.edits.release(chat);
			if (this.flows.get(chat) === flow) {
				this.flows.delete(chat);
				// Only a turn that completed hands the chat on to its next queued message.
				const turns = this.channels.state<ChatState>(chat)?.turns;
				if (ended && turns?.at(-1)?.state === 'complete') {
					this.consumeQueued(chat);
				}
			}
		}
	}

	/** Reserves the chat's run for the turn, opening or reopening the run when there is none that can take it. */
	private async begin(flow: Flow, chat: string, session: string, message: Message): Promise<{ runId: string; start: () => Promise<void> }> {
		let stored = this.sessions.runOf(chat);
		if (stored?.agent !== undefined && message.model !== undefined && this.runs.agentKeyOf(message.model.id) !== stored.agent) {
			// The chat goes on with another agent, or one that cannot be found: the old run is let go before the new one opens, so a failure to open leaves none behind.
			this.sessions.setRun(chat, undefined);
			await this.runs.close(stored.runId).catch((error: unknown) => this.log(`Could not close the run ${stored?.runId}: ${errorText(error)}`, 'debug'));
			stored = undefined;
		}
		let runId = stored?.runId;
		let handoff: string | undefined;
		let reopened = false;
		for (; ;) {
			if (runId === undefined) {
				runId = await this.open(flow, chat, session, message, stored?.agentSessionId);
				// The new agent session has not seen the chat, so it gets the handoff whenever it has no saved session to resume.
				handoff = stored?.agentSessionId === undefined ? handoffOf(this.channels.state<ChatState>(chat)?.turns ?? [], this.runs.handoffOptions()) : undefined;
			}
			try {
				const prompt = handoff === undefined ? promptOf(message) : [{ type: 'text' as const, text: handoff }, ...promptOf(message)];
				const effort = message.model?.config?.thinkingLevel;
				const start = this.runs.begin(runId, { prompt, model: message.model?.id, ...(typeof effort === 'string' ? { reasoningEffort: effort } : {}), requestId: flow.turnId }, event => flow.translator.event(event), flow.controller.signal, { approval: () => this.sessions.approvalOf(chat), mode: () => this.sessions.modeOf(chat) });
				return { runId, start };
			} catch (error) {
				if (reopened || !(error instanceof RunError) || (error.code !== RUN_CLOSED_CODE && error.status !== 404)) {
					throw error;
				}
				reopened = true;
				runId = undefined;
			}
		}
	}

	private async open(flow: Flow, chat: string, session: string, message: Message, agentSessionId: string | undefined): Promise<string> {
		const sessionState = this.channels.state<SessionState>(session);
		const folder = sessionState?.workingDirectories?.[0];
		const model = message.model?.id ?? this.runs.models()[0]?.id ?? '';
		const from = this.inheritedPlugins.get(session);
		const inherited = from !== undefined && !sessionState?.activeClients?.length ? this.channels.state<SessionState>(from) : undefined;
		const loaded = await this.sessions.loadPlugins(inherited ?? sessionState);
		// What a session borrows is not its own clients' customizations, so it is not reported as such.
		if (!inherited) {
			this.apply(session, { type: 'session/customizationsChanged', customizations: loaded.report } as unknown as StateAction);
		}
		const created = await this.runs.create(
			{ model, cwd: folder === undefined ? '' : fileURLToPath(folder), preset: '', clientTools: clientToolsOf(activeToolsOf(sessionState)), instructions: loaded.rules },
			{
				plugins: loaded.folders,
				resume: agentSessionId === undefined ? undefined : {
					sessionId: agentSessionId,
					onFresh: () => this.apply(chat, { type: 'chat/responsePart', turnId: flow.turnId, part: { kind: 'systemNotification', content: STARTS_FRESH } } as unknown as StateAction),
				},
			}
		);
		if (this.sessions.sessionOf(chat) === undefined) {
			// The session was disposed while the run opened, and nothing else will close this run.
			await this.runs.close(created.runId).catch((error: unknown) => this.log(`Could not close the run ${created.runId}: ${errorText(error)}`, 'debug'));
			throw new Error('The session was disposed.');
		}
		this.sessions.setRun(chat, { runId: created.runId, agentSessionId: this.runs.sessionIdOf(created.runId), agent: created.agent });
		return created.runId;
	}
}
