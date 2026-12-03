/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { HubToolCall, HubToolGroup } from '../../engine/agentRuns/hubToolGroups';
import type { RunService } from '../../engine/agentRuns/RunService';
import type { ToolResult } from '../../engine/model/chat';
import type { ChannelStore } from './channels';
import type { ChatState, Message, SessionState, StateAction } from './protocol';
import { CONTEXT_DETAILS, RELATIONSHIPS, SEND_DELIVERIES, SEND_OPERATIONS, SESSION_STATUSES, SESSION_TOOLS, SESSION_TOOL_NAMES, TITLE_LENGTH } from './sessionTools';
import type { SessionRecord, Sessions } from './sessions';
import type { TurnFlow } from './turnFlow';

/** A chat made by `create_session` from a chat made that way is one level deeper; at this depth the tool refuses. */
const MAX_SPAWN_DEPTH = 3;
/** How many chats and sessions one session may make in all. */
const MAX_MADE_PER_SESSION = 50;

const DEFAULT_TRANSCRIPT_LIMIT = 10;
const MAX_TRANSCRIPT_LIMIT = 50;
/** How many characters of an assistant reply one `get_session_context` page returns. */
const RESPONSE_PAGE_LENGTH = 8000;

type ContextDetail = typeof CONTEXT_DETAILS[number];

/** How many characters of each part of a turn a detail level keeps; 0 leaves the part out. */
const CONTEXT_CAPS: Record<ContextDetail, { user: number; assistant: number; toolInput: number }> = {
	summary: { user: 160, assistant: 140, toolInput: 0 },
	digest: { user: 300, assistant: 800, toolInput: 0 },
	full: { user: 1000, assistant: 2000, toolInput: 200 },
};

/** The parts of a turn the context tool reads. */
interface ContextTurn {
	readonly id?: string;
	readonly state: string;
	readonly message: { readonly text: string };
	readonly responseParts: ReadonlyArray<{ kind: string; content?: string; toolCall?: { toolName: string; status?: string; toolInput?: unknown } }>;
}

/** A message a chat sent to another chat that was still queued when it was sent. */
interface SentMessage {
	readonly chat: string;
	readonly from: string;
	revision: number;
}

const assistantTextOf = (turn: ContextTurn): string => turn.responseParts.filter(part => part.kind === 'markdown').map(part => part.content ?? '').join('').trim();

/** `text` cut to `max` characters, ending in an ellipsis when it was cut. */
function shorten(text: string, max: number): { text: string; cut: boolean } {
	const trimmed = text.trim();
	return trimmed.length <= max ? { text: trimmed, cut: false } : { text: `${trimmed.slice(0, Math.max(0, max - 1))}…`, cut: true };
}

export interface SessionToolDeps {
	readonly sessions: Sessions;
	readonly turns: TurnFlow;
	readonly channels: ChannelStore;
	readonly runs: RunService;
	readonly log: (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => void;
}

const errorResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
const jsonResult = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

const argsOf = (input: unknown): Record<string, unknown> => typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
const textOf = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** The path a workspace names: an absolute path or a `file:` URI; `undefined` when it is neither. */
function folderPathOf(workspace: string): string | undefined {
	if (/^file:/i.test(workspace)) {
		try {
			return fileURLToPath(workspace);
		} catch {
			return undefined;
		}
	}
	return path.isAbsolute(workspace) ? workspace : undefined;
}

const sameFolder = (a: string, b: string): boolean => {
	const [left, right] = [path.resolve(a), path.resolve(b)];
	return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

/** The hub's session tools: they start, list and inspect sessions and chats from inside a chat's run. */
export function sessionToolGroup(deps: SessionToolDeps): HubToolGroup {
	const { sessions, turns, channels, runs, log } = deps;
	/** How many levels of `create_session` a chat stands under; a chat nobody made that way is not in it. */
	const depthOf = new Map<string, number>();
	/** How many chats and sessions each session has made. */
	const madeIn = new Map<string, number>();

	/** The model id a tool call asks for, or the caller's own when it asks for none; `undefined` when no such model exists. */
	function modelOf(requested: unknown, own: string): string | undefined {
		if (requested === undefined || requested === '' || requested === own) {
			return own;
		}
		if (typeof requested !== 'string') {
			return undefined;
		}
		const models = runs.models();
		const byId = models.find(model => model.id === requested);
		const byName = models.filter(model => model.name.toLowerCase() === requested.toLowerCase());
		return byId?.id ?? (byName.length === 1 ? byName[0].id : undefined);
	}

	/** The caller's effective approval and mode, written under the names the caller's session uses. */
	function pickerValuesOf(chat: string, session: string): { pickers: NonNullable<ReturnType<Sessions['pickersOf']>>; values: Record<string, unknown> } | undefined {
		const pickers = sessions.pickersOf(session);
		if (!pickers) {
			return undefined;
		}
		const chatValues = channels.state<ChatState>(chat)?.config?.values ?? {};
		const sessionValues = channels.state<SessionState>(session)?.config?.values ?? {};
		const values: Record<string, unknown> = {};
		for (const key of [pickers.approval.key, pickers.mode.key]) {
			const value = key in chatValues ? chatValues[key] : sessionValues[key];
			if (value !== undefined) {
				values[key] = value;
			}
		}
		return { pickers, values };
	}

	function createSession(input: unknown, call: HubToolCall): ToolResult {
		const args = argsOf(input);
		const caller = turns.chatOfRun(call.runId);
		const session = caller === undefined ? undefined : sessions.sessionOf(caller);
		if (caller === undefined || session === undefined) {
			return errorResult('No chat is answering this run.');
		}
		const relationship = (RELATIONSHIPS as readonly unknown[]).includes(args.relationship) ? args.relationship as typeof RELATIONSHIPS[number] : undefined;
		const prompt = textOf(args.prompt);
		const title = textOf(args.title)?.trim().slice(0, TITLE_LENGTH);
		if (relationship === undefined || prompt === undefined || title === undefined) {
			return errorResult('create_session needs a relationship (`currentSession` or `independent`), a prompt and a title.');
		}
		if (args.workspace !== undefined && relationship !== 'independent') {
			return errorResult('`workspace` applies only to an `independent` session; a chat in the current session shares its workspace.');
		}
		const model = modelOf(args.model, call.model);
		if (model === undefined) {
			return errorResult(`No model "${String(args.model)}"; call list_models to see the models.`);
		}
		const depth = depthOf.get(caller) ?? 0;
		if (depth >= MAX_SPAWN_DEPTH) {
			return errorResult(`Work made by create_session may nest at most ${MAX_SPAWN_DEPTH} levels deep.`);
		}
		if ((madeIn.get(session) ?? 0) >= MAX_MADE_PER_SESSION) {
			return errorResult(`A session may make at most ${MAX_MADE_PER_SESSION} chats and sessions with create_session.`);
		}
		const picked = pickerValuesOf(caller, session);
		if (!picked) {
			return errorResult('The current session is not known.');
		}
		const message = { text: prompt, origin: { kind: 'agent' }, model: { id: model } } as unknown as Message;

		if (relationship === 'currentSession') {
			const chat = `ahp-chat:/${randomUUID()}`;
			sessions.addPeerChat(session, { resource: chat, title, config: picked.values });
			madeIn.set(session, (madeIn.get(session) ?? 0) + 1);
			depthOf.set(chat, depth + 1);
			if (turns.startTurn(chat, message) === undefined) {
				return errorResult(`The chat ${chat} was made but its first turn could not start.`);
			}
			return jsonResult({ session, chat });
		}

		const folder = workspaceOf(args.workspace, session);
		if ('error' in folder) {
			return errorResult(folder.error);
		}
		const made = sessions.openSession({ folder: folder.url, pickers: picked.pickers, configValues: picked.values });
		madeIn.set(session, (madeIn.get(session) ?? 0) + 1);
		depthOf.set(made.chat, depth + 1);
		turns.inheritPlugins(made.session, session);
		if (turns.startTurn(made.chat, message) === undefined) {
			return errorResult(`The session ${made.session} was made but its first turn could not start.`);
		}
		// The first turn names the session after its message; the title the agent chose wins.
		turns.titleChat(made.chat, title);
		return jsonResult(made);
	}

	/** The folder an independent session works in, as a `file:` URL: the one named, else the caller session's. */
	function workspaceOf(workspace: unknown, session: string): { url: string } | { error: string } {
		if (workspace === undefined || workspace === '') {
			const own = channels.state<SessionState>(session)?.workingDirectories?.[0];
			return own === undefined ? { error: 'The current session has no workspace; name one in `workspace`.' } : { url: own };
		}
		const folder = typeof workspace === 'string' ? folderPathOf(workspace) : undefined;
		if (folder === undefined) {
			return { error: '`workspace` must be an absolute folder path or a `file:` URI.' };
		}
		try {
			if (!fs.statSync(folder).isDirectory()) {
				return { error: `${folder} is not a folder.` };
			}
		} catch {
			return { error: `The folder ${folder} does not exist.` };
		}
		return { url: pathToFileURL(folder).href };
	}

	function recordOf(session: string | undefined): SessionRecord | undefined {
		return session === undefined ? undefined : sessions.records().find(record => record.session === session);
	}

	function listSessions(input: unknown): ToolResult {
		const args = argsOf(input);
		const records = sessions.records();
		if (args.session !== undefined) {
			return jsonResult({ sessions: records.filter(record => record.session === args.session) });
		}
		const statuses = Array.isArray(args.status) ? args.status.filter((status): status is string => (SESSION_STATUSES as readonly unknown[]).includes(status)) : [];
		const includeArchived = args.includeArchived === true || statuses.includes('archived');
		const after = typeof args.createdAfter === 'string' ? Date.parse(args.createdAfter) : undefined;
		const before = typeof args.createdBefore === 'string' ? Date.parse(args.createdBefore) : undefined;
		if (Number.isNaN(after) || Number.isNaN(before)) {
			return errorResult('`createdAfter` and `createdBefore` must be ISO-8601 timestamps.');
		}
		const workspace = typeof args.workspace === 'string' ? folderPathOf(args.workspace) : undefined;
		if (args.workspace !== undefined && workspace === undefined) {
			return errorResult('`workspace` must be an absolute folder path or a `file:` URI.');
		}
		const listed = records.filter(record => {
			const created = Date.parse(record.createdAt);
			return (includeArchived || !record.archived)
				&& (statuses.length === 0 || statuses.includes(record.status) || (record.archived && statuses.includes('archived')))
				&& (workspace === undefined || record.workingDirectories.some(url => { const own = folderPathOf(url); return own !== undefined && sameFolder(own, workspace); }))
				&& (after === undefined || created >= after)
				&& (before === undefined || created <= before);
		});
		return jsonResult({ sessions: listed });
	}

	function listModels(): ToolResult {
		const agents = new Map<string, Array<Record<string, unknown>>>();
		for (const model of runs.models()) {
			const entry = { id: model.id, name: model.name, ...(model.efforts?.length ? { reasoningEfforts: model.efforts.map(effort => effort.value), ...(model.defaultEffort === undefined ? {} : { defaultReasoningEffort: model.defaultEffort }) } : {}) };
			agents.set(model.agent, [...(agents.get(model.agent) ?? []), entry]);
		}
		return jsonResult({ agents: [...agents].map(([agent, models]) => ({ agent, models })) });
	}

	/** The chat and session a `session` or `chat` URI names; a session URI names its default chat. */
	function targetOf(uri: unknown): { session: string; chat: string } | undefined {
		if (typeof uri !== 'string') {
			return undefined;
		}
		const owner = sessions.sessionOf(uri);
		if (owner !== undefined) {
			return { session: owner, chat: uri };
		}
		const chat = recordOf(uri) ? channels.state<SessionState>(uri)?.defaultChat : undefined;
		return chat === undefined ? undefined : { session: uri, chat };
	}

	const apply = (channel: string, action: object): void => { channels.apply(channel, action as StateAction); };

	/** The pending messages the chats sent, by message id; a message is the caller's own only when its sender is the caller. */
	const sent = new Map<string, SentMessage>();
	/** The turn each queued message started, by message id. */
	const startedTurns = new Map<string, string>();
	channels.onEnvelope(({ action }) => {
		const started = action as unknown as { type: string; turnId?: string; queuedMessageId?: string };
		if (started.type === 'chat/turnStarted' && started.queuedMessageId !== undefined && started.turnId !== undefined) {
			startedTurns.set(started.queuedMessageId, started.turnId);
		}
	});

	const UNKNOWN_TARGET = '`session` must be the URI of a known session or chat (see list_sessions).';

	function sendMessage(input: unknown, call: HubToolCall): ToolResult {
		const args = argsOf(input);
		const caller = turns.chatOfRun(call.runId);
		if (caller === undefined) {
			return errorResult('No chat is answering this run.');
		}
		const operation = args.operation ?? 'send';
		if (!(SEND_OPERATIONS as readonly unknown[]).includes(operation)) {
			return errorResult(`operation must be one of ${SEND_OPERATIONS.join(', ')}.`);
		}
		const target = targetOf(args.session);
		if (!target) {
			return errorResult(UNKNOWN_TARGET);
		}
		if (target.chat === caller) {
			return errorResult('Refusing to send a message to the chat this tool runs in.');
		}
		const text = textOf(args.message);
		if (operation === 'send') {
			const delivery = args.delivery ?? 'queue';
			if (delivery === 'steer') {
				return errorResult('Steering is not supported; use `delivery: "queue"` to send a separate turn.');
			}
			if (!(SEND_DELIVERIES as readonly unknown[]).includes(delivery)) {
				return errorResult(`delivery must be one of ${SEND_DELIVERIES.join(', ')}.`);
			}
			const state = channels.state<ChatState>(target.chat);
			if (text === undefined || !state || state.interactivity === 'read-only') {
				return errorResult(text === undefined ? '`message` is required.' : `The chat ${target.chat} takes no messages.`);
			}
			const model = state.turns.at(-1)?.message.model;
			const { id } = turns.queue(target.chat, { text, origin: { kind: 'agent' }, ...(model ? { model } : {}) } as unknown as Message);
			sent.set(id, { chat: target.chat, from: caller, revision: 1 });
			const pending = channels.state<ChatState>(target.chat)?.queuedMessages?.some(entry => entry.id === id) === true;
			return jsonResult({ action: pending ? 'queued' : 'started', messageId: id, revision: 1, status: pending ? 'pending' : 'processing', session: target.session, chat: target.chat });
		}

		const id = textOf(args.messageId);
		const expected = args.expectedRevision;
		if (id === undefined || typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
			return errorResult('`messageId` and a positive integer `expectedRevision` are required.');
		}
		const own = sent.get(id);
		if (!own || own.from !== caller || own.chat !== target.chat) {
			return errorResult(`No message ${id} was sent by this chat to ${target.chat}.`);
		}
		const done = operation === 'replace' ? 'notReplaced' : 'notCancelled';
		const queued = channels.state<ChatState>(own.chat)?.queuedMessages?.find(entry => entry.id === id);
		if (!queued) {
			const turn = startedTurns.get(id);
			if (turn === undefined) {
				sent.delete(id);
				return errorResult(`The message ${id} is no longer queued and never started.`);
			}
			const status = channels.state<ChatState>(own.chat)?.activeTurn?.id === turn ? 'processing' : 'completed';
			return jsonResult({ action: done, messageId: id, status, revision: own.revision, session: target.session, chat: own.chat });
		}
		if (own.revision !== expected) {
			return errorResult(`The message ${id} is at revision ${own.revision}, not ${expected}; read it again with get_session_context.`);
		}
		if (operation === 'cancel') {
			apply(own.chat, { type: 'chat/pendingMessageRemoved', kind: 'queued', id });
			sent.delete(id);
			return jsonResult({ action: 'cancelled', messageId: id, revision: own.revision, session: target.session, chat: own.chat });
		}
		if (text === undefined) {
			return errorResult('`message` is required to replace a message.');
		}
		apply(own.chat, { type: 'chat/pendingMessageSet', kind: 'queued', id, message: { ...queued.message, text } });
		own.revision++;
		return jsonResult({ action: 'replaced', messageId: id, revision: own.revision, status: 'pending', replacedMessage: queued.message.text, session: target.session, chat: own.chat });
	}

	function sessionContext(input: unknown, call: HubToolCall): ToolResult {
		const args = argsOf(input);
		const target = targetOf(args.session);
		const state = target && channels.state<ChatState>(target.chat);
		if (!target || !state) {
			return errorResult(UNKNOWN_TARGET);
		}
		const detail = args.detail ?? 'summary';
		if (!(CONTEXT_DETAILS as readonly unknown[]).includes(detail)) {
			return errorResult(`detail must be one of ${CONTEXT_DETAILS.join(', ')}.`);
		}
		const limit = args.transcriptLimit ?? DEFAULT_TRANSCRIPT_LIMIT;
		if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
			return errorResult('transcriptLimit must be a positive number.');
		}
		const responseTurnId = args.responseTurnId === undefined ? undefined : textOf(args.responseTurnId);
		const offset = args.responseOffset ?? 0;
		if (args.responseTurnId !== undefined && responseTurnId === undefined) {
			return errorResult('responseTurnId must be a turn id.');
		}
		if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || (args.responseOffset !== undefined && responseTurnId === undefined)) {
			return errorResult('responseOffset must be a nonnegative integer and requires responseTurnId.');
		}
		const done = state.turns as unknown as ContextTurn[];

		if (responseTurnId !== undefined) {
			const turn = done.find(candidate => candidate.id === responseTurnId);
			if (!turn) {
				return errorResult('That response turn is unavailable; read the session context again for current responseTurnId values.');
			}
			const reply = assistantTextOf(turn);
			if (offset > reply.length) {
				return errorResult('responseOffset exceeds the response length.');
			}
			const end = Math.min(offset + RESPONSE_PAGE_LENGTH, reply.length);
			return jsonResult({
				session: target.session, chat: target.chat, responseTurnId, responseOffset: offset, state: turn.state,
				assistant: reply.slice(offset, end), responseLength: reply.length,
				...(end < reply.length ? { nextResponseOffset: end } : {}), truncated: end < reply.length,
			});
		}

		const caps = CONTEXT_CAPS[detail as ContextDetail];
		let truncated = false;
		const cut = (text: string, max: number): string | undefined => {
			if (max <= 0 || !text) {
				return undefined;
			}
			const result = shorten(text, max);
			truncated ||= result.cut;
			return result.text || undefined;
		};
		const active = state.activeTurn as unknown as Omit<ContextTurn, 'state'> | undefined;
		const entries: ContextTurn[] = [...done, ...(active ? [{ ...active, state: 'inProgress' }] : [])];
		const max = Math.min(Math.floor(limit), MAX_TRANSCRIPT_LIMIT);
		const start = Math.max(0, entries.length - max);
		truncated ||= start > 0;
		const transcript = entries.slice(start).map((entry, index) => {
			const user = cut(entry.message.text, caps.user);
			const reply = assistantTextOf(entry);
			const assistant = cut(reply, caps.assistant);
			const calls = entry.responseParts.flatMap(part => part.toolCall ? [part.toolCall] : []);
			const toolCalls = detail === 'summary' || calls.length === 0 ? undefined : calls.map(tool => {
				const input = caps.toolInput > 0 && tool.status !== 'streaming' && typeof tool.toolInput === 'string' ? cut(tool.toolInput, caps.toolInput) : undefined;
				return caps.toolInput > 0 ? { name: tool.toolName, ...(input === undefined ? {} : { input }) } : tool.toolName;
			});
			return {
				turn: start + index + 1, state: entry.state,
				...(user === undefined ? {} : { user }), ...(assistant === undefined ? {} : { assistant }),
				...(reply.length > caps.assistant ? { assistantTruncated: true, ...(entry.id === undefined ? {} : { responseTurnId: entry.id }) } : {}),
				...(toolCalls ? { toolCalls } : {}),
			};
		});
		const caller = turns.chatOfRun(call.runId);
		const messagesSentByMe = caller === undefined ? undefined : (state.queuedMessages ?? []).flatMap(entry => {
			const own = sent.get(entry.id);
			return own?.from === caller && own.chat === target.chat
				? [{ messageId: entry.id, revision: own.revision, delivery: 'queue', status: 'pending', message: cut(entry.message.text, caps.user) ?? '' }]
				: [];
		});
		return jsonResult({ session: target.session, chat: target.chat, detail, transcript, ...(messagesSentByMe === undefined ? {} : { messagesSentByMe }), truncated });
	}

	function renameChat(input: unknown, call: HubToolCall): ToolResult {
		const args = argsOf(input);
		const title = textOf(args.title)?.trim();
		if (title === undefined) {
			return errorResult('rename_chat needs a title.');
		}
		if (title.length > TITLE_LENGTH) {
			return errorResult(`A title may have at most ${TITLE_LENGTH} characters.`);
		}
		const caller = turns.chatOfRun(call.runId);
		const target = args.chat === undefined ? (caller === undefined ? undefined : { chat: caller, session: sessions.sessionOf(caller) }) : targetOf(args.chat);
		if (!target?.session) {
			return errorResult(args.chat === undefined ? 'No chat is answering this run.' : '`chat` must be the URI of a known chat or session.');
		}
		if (args.session !== undefined && args.session !== target.session) {
			return errorResult(`The chat ${target.chat} belongs to ${target.session}, not ${String(args.session)}.`);
		}
		turns.retitle(target.chat, title);
		return jsonResult({ session: target.session, chat: target.chat, title });
	}

	function archiveChat(input: unknown, call: HubToolCall): ToolResult {
		const caller = turns.chatOfRun(call.runId);
		const target = targetOf(argsOf(input).chat);
		if (caller === undefined) {
			return errorResult('No chat is answering this run.');
		}
		if (!target) {
			return errorResult('`chat` must be the URI of a known chat or session.');
		}
		if (target.chat === caller) {
			return errorResult('Refusing to archive the chat this tool runs in.');
		}
		if (channels.state<SessionState>(target.session)?.defaultChat !== target.chat) {
			apply(target.chat, { type: 'chat/isArchivedChanged', isArchived: true });
			// The chat's summary in the session holds the same status as the chat.
			const status = channels.state<ChatState>(target.chat)?.status;
			apply(target.session, { type: 'session/chatUpdated', chat: target.chat, changes: { status } });
			return jsonResult({ archived: 'chat', session: target.session, chat: target.chat });
		}
		if (target.session === sessions.sessionOf(caller)) {
			return errorResult('Refusing to archive the main chat of the session this tool runs in.');
		}
		apply(target.session, { type: 'session/isArchivedChanged', isArchived: true });
		return jsonResult({ archived: 'session', session: target.session, chat: target.chat });
	}

	async function deleteSession(input: unknown, call: HubToolCall): Promise<ToolResult> {
		const uri = argsOf(input).session;
		const caller = turns.chatOfRun(call.runId);
		const record = typeof uri === 'string' ? recordOf(uri) : undefined;
		if (caller === undefined) {
			return errorResult('No chat is answering this run.');
		}
		if (!record) {
			return errorResult('`session` must be the URI of a known session (see list_sessions).');
		}
		if (record.session === sessions.sessionOf(caller)) {
			return errorResult('Refusing to delete the session this tool runs in.');
		}
		if (!await call.confirm('Delete session', `Permanently delete "${record.title}" (${record.session}) and its stored data. This cannot be undone.`)) {
			return errorResult(`Deleting ${record.session} was refused; nothing was deleted.`);
		}
		await sessions.disposeSession(record.session);
		return jsonResult({ deleted: record.session });
	}

	return {
		id: 'sessions',
		label: 'Sessions',
		required: false,
		names: SESSION_TOOL_NAMES,
		confirms: ['delete_session'],
		toolsFor: offer => offer.depth === 0 ? SESSION_TOOLS : [],
		call: async (name, input, call) => {
			try {
				switch (name) {
					case 'create_session':
						return createSession(input, call);
					case 'get_current_session': {
						const caller = turns.chatOfRun(call.runId);
						const record = recordOf(caller === undefined ? undefined : sessions.sessionOf(caller));
						return record ? jsonResult(record) : errorResult('No chat is answering this run.');
					}
					case 'list_sessions':
						return listSessions(input);
					case 'list_models':
						return listModels();
					case 'send_message':
						return sendMessage(input, call);
					case 'get_session_context':
						return sessionContext(input, call);
					case 'rename_chat':
						return renameChat(input, call);
					case 'archive_chat':
						return archiveChat(input, call);
					case 'delete_session':
						return await deleteSession(input, call);
					default:
						return errorResult(`Unknown tool ${name}.`);
				}
			} catch (error) {
				log(`The tool ${name} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, 'debug');
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},
	};
}
