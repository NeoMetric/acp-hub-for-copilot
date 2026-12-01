/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { fileURLToPath } from 'node:url';
import { RunError, type RunService } from '../../engine/agentRuns/RunService';
import { RUN_CLOSED_CODE } from '../http/wire';
import type { ChannelStore } from './channels';
import { activeToolsOf, clientToolsOf, ownerOfTool } from './clientTools';
import { EditRecorder } from './edits';
import { promptOf } from './promptOf';
import type { ChatState, Message, SessionState, StateAction } from './protocol';
import type { ClientActionEvent, Sessions } from './sessions';
import { TerminalRecorder } from './terminals';
import { TurnTranslator, type TranslatorHooks } from './turns';

type Log = (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => void;

const TURN_RUNNING = 'A turn is already running.';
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

	constructor(
		private readonly sessions: Sessions,
		private readonly channels: ChannelStore,
		private readonly runs: RunService,
		private readonly log: Log
	) {
		this.terminals = new TerminalRecorder(channels, sessions);
		this.edits = new EditRecorder(sessions);
		this.translatorHooks = {
			reply: (runId, reply) => { this.runs.reply(runId, reply); },
			clientOf: (name, context) => ownerOfTool(this.sessionStateOf(context.chat), name),
			terminals: this.terminals,
			edits: this.edits,
		};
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
		hooks.onSessionDisposed = (_session, chats) => this.disposed(chats);
	}

	/** Stops every running turn; the host is going away. */
	dispose(): void {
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
				return this.channels.state<ChatState>(event.chat)?.activeTurn ? TURN_RUNNING : undefined;
			case 'chat/toolCallConfirmed': {
				const flow = this.flows.get(event.chat);
				return flow && flow.turnId === action.turnId && flow.translator.isPending(action.toolCallId) ? undefined : NO_CONFIRMATION;
			}
			case 'chat/toolCallComplete': {
				const flow = this.flows.get(event.chat);
				return flow && flow.turnId === action.turnId && flow.translator.isClientPending(action.toolCallId) ? undefined : NO_CLIENT_TOOL;
			}
			default:
				return undefined;
		}
	}

	private confirmed(event: ClientActionEvent): void {
		const action = event.action as unknown as TurnAction;
		const flow = this.flows.get(event.chat);
		const reply = flow?.translator.confirm(action.toolCallId, action.selectedOptionId, action.approved);
		if (flow?.runId !== undefined && reply) {
			this.runs.reply(flow.runId, reply);
		}
	}

	private clientToolCompleted(event: ClientActionEvent): void {
		const { toolCallId, result } = event.action as unknown as TurnAction & { result: Parameters<TurnTranslator['clientResult']>[1] };
		const flow = this.flows.get(event.chat);
		const reply = flow?.translator.clientResult(toolCallId, result);
		if (flow?.runId !== undefined && reply) {
			this.runs.reply(flow.runId, reply);
		}
	}

	private cancelled(event: ClientActionEvent): void {
		const flow = this.flows.get(event.chat);
		if (!flow || flow.turnId !== (event.action as unknown as TurnAction).turnId) {
			return;
		}
		flow.cancelled = true;
		flow.translator.cancel();
		if (flow.runId !== undefined) {
			this.runs.cancel(flow.runId);
		}
	}

	private disposed(chats: readonly string[]): void {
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
		const translator = new TurnTranslator(chat, turnId, action => this.apply(chat, action), this.translatorHooks);
		const flow: Flow = { turnId, translator, controller: new AbortController(), runId: undefined, cancelled: false, done: Promise.resolve() };
		this.flows.set(chat, flow);
		const first = (this.channels.state<ChatState>(chat)?.turns.length ?? 0) === 0;
		if (first) {
			this.titleFrom(session, message);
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

	private titleFrom(session: string, message: Message): void {
		const title = message.text.slice(0, TITLE_LENGTH).trim();
		if (title !== '' && this.channels.has(session)) {
			this.channels.apply(session, { type: 'session/titleChanged', title } as StateAction);
		}
	}

	private async drive(flow: Flow, event: ClientActionEvent, previous: Promise<void> | undefined): Promise<void> {
		const { chat, session } = event;
		const { message } = event.action as unknown as TurnAction;
		try {
			// A cancelled turn may still be letting go of its run.
			await previous;
			if (flow.cancelled) {
				return;
			}
			const run = await this.begin(flow, chat, session, message);
			flow.runId = run.runId;
			flow.translator.runId = run.runId;
			const finished = run.start();
			if (flow.cancelled) {
				this.runs.cancel(run.runId);
			}
			await finished;
			flow.translator.end();
		} catch (error) {
			this.log(`The turn ${flow.turnId} failed: ${errorText(error)}`, 'debug');
			flow.translator.event({ type: 'error', message: errorText(error) });
		} finally {
			this.terminals.release(chat);
			this.edits.release(chat);
			if (this.flows.get(chat) === flow) {
				this.flows.delete(chat);
			}
		}
	}

	/** Reserves the chat's run for the turn, opening or reopening the run when there is none that can take it. */
	private async begin(flow: Flow, chat: string, session: string, message: Message): Promise<{ runId: string; start: () => Promise<void> }> {
		const stored = this.sessions.runOf(chat);
		let runId = stored?.runId;
		let reopened = false;
		for (; ;) {
			runId ??= await this.open(flow, chat, session, message, stored?.agentSessionId);
			try {
				const start = this.runs.begin(runId, { prompt: promptOf(message), model: message.model?.id, requestId: flow.turnId }, event => flow.translator.event(event), flow.controller.signal);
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
		const chatState = this.channels.state<ChatState>(chat);
		const sessionState = this.channels.state<SessionState>(session);
		const folder = sessionState?.workingDirectories?.[0];
		const values = (sessionState?.config as { values?: Record<string, unknown> } | undefined)?.values ?? {};
		const model = message.model?.id ?? this.runs.models().find(candidate => candidate.agent === chatState?.provider)?.id ?? '';
		const created = await this.runs.create(
			{ model, cwd: folder === undefined ? '' : fileURLToPath(folder), preset: String(values.preset ?? ''), clientTools: clientToolsOf(activeToolsOf(sessionState)) },
			{
				resume: agentSessionId === undefined ? undefined : {
					sessionId: agentSessionId,
					onFresh: () => this.apply(chat, { type: 'chat/responsePart', turnId: flow.turnId, part: { kind: 'systemNotification', content: STARTS_FRESH } } as unknown as StateAction),
				},
			}
		);
		this.sessions.setRun(chat, { runId: created.runId, agentSessionId: this.runs.sessionIdOf(created.runId) });
		return created.runId;
	}
}
