/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { ClientFolders, PickerNames } from '../../core/clientFolders';
import type { RunService } from '../../engine/agentRuns/RunService';
import type { ChannelStore } from './channels';
import { INVALID_PARAMS, NOT_FOUND, RpcError, type AhpConnection } from './connection';
import {
	loadClientDispatchable, ROOT, type ActionEnvelope, type ChatState, type Message, type SessionConfigSchema, type SessionState,
	type SessionSummary, type StateAction, type TerminalState
} from './protocol';
import { CONTENT_SCHEME } from './edits';
import { PluginLoader, type LoadedPlugins } from './plugins';
import { approvalOf, modeOf, NEUTRAL_PICKERS, pickerProperties, type AgentMode, type ApprovalLevel } from './pickers';
import { HUB_PROVIDER } from './rootState';
import { AhpSessionStore, type StoredRun, type StoredSession } from './sessionStore';

type Log = (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => void;

const MAX_FOLDERS = 20;
const SESSION_ALREADY_EXISTS = -32003;
const NO_AGENT_FOR_PROVIDER = -32002;
const HOST_ONLY = 'Only the host sends this action.';

/** The chat actions after which a session is written to the store; deltas and the like are left out. */
const PERSISTED_CHAT_ACTIONS = new Set(['chat/turnStarted', 'chat/turnComplete', 'chat/turnCancelled', 'chat/error', 'chat/turnsLoaded', 'chat/configChanged', 'chat/pendingMessageSet', 'chat/pendingMessageRemoved', 'chat/queuedMessagesReordered']);

/** The summary fields that never change, which `root/sessionSummaryChanged` leaves out. */
const SUMMARY_IDENTITY = new Set(['resource', 'provider', 'createdAt']);

// SessionStatus is a bit field (a const enum in the package, so its values are repeated here).
const STATUS_ERROR = 2;
const STATUS_IN_PROGRESS = 1 << 3;
const STATUS_INPUT_NEEDED = STATUS_IN_PROGRESS | (1 << 4);
const STATUS_ARCHIVED = 1 << 6;
const STATUS_ACTIVITY_MASK = (1 << 5) - 1;

/** The name of a status bit field's activity: idle, inProgress, inputNeeded or error. */
function statusNameOf(status: number): string {
	if ((status & STATUS_INPUT_NEEDED) === STATUS_INPUT_NEEDED) {
		return 'inputNeeded';
	}
	if ((status & STATUS_IN_PROGRESS) !== 0) {
		return 'inProgress';
	}
	return (status & STATUS_ERROR) !== 0 ? 'error' : 'idle';
}

/** A session as the session tools read it. */
export interface SessionRecord {
	readonly session: string;
	readonly title: string;
	readonly status: string;
	readonly workingDirectories: string[];
	readonly createdAt: string;
	readonly modifiedAt: string;
	readonly archived: boolean;
	readonly chats: Array<{ chat: string; title: string; main: boolean; status: string }>;
}

type FieldKind = 'string' | 'boolean' | 'object' | 'array';

const SESSION_REQUIRED: Record<string, Record<string, FieldKind>> = {
	'session/titleChanged': { title: 'string' },
	'session/activeClientSet': { activeClient: 'object' },
	'session/activeClientRemoved': { clientId: 'string' },
	'session/workingDirectorySet': { directory: 'string' },
	'session/workingDirectoryRemoved': { directory: 'string' },
	'session/workingDirectoryReplaced': { directory: 'string', replacement: 'string' },
	'session/customizationToggled': { id: 'string', enablement: 'array' },
	'session/mcpServerStartRequested': { id: 'string' },
	'session/mcpServerStopRequested': { id: 'string' },
	'session/mcpServerBackgroundRequested': { id: 'string' },
	'session/isReadChanged': { isRead: 'boolean' },
	'session/isArchivedChanged': { isArchived: 'boolean' },
	'session/configChanged': { config: 'object' },
};

const TOOL_CALL = { turnId: 'string', toolCallId: 'string' } as const;

const CHAT_REQUIRED: Record<string, Record<string, FieldKind>> = {
	'chat/turnStarted': { turnId: 'string', startedAt: 'string', message: 'object' },
	'chat/toolCallConfirmed': { ...TOOL_CALL, approved: 'boolean' },
	'chat/toolCallComplete': { ...TOOL_CALL, result: 'object' },
	'chat/toolCallResultConfirmed': { ...TOOL_CALL, approved: 'boolean' },
	'chat/toolCallContentChanged': { ...TOOL_CALL, content: 'array' },
	'chat/turnCancelled': { turnId: 'string' },
	'chat/turnResume': { turnId: 'string' },
	'chat/workingDirectorySet': { directory: 'string' },
	'chat/workingDirectoryRemoved': { directory: 'string' },
	'chat/pendingMessageSet': { kind: 'string', id: 'string', message: 'object' },
	'chat/pendingMessageRemoved': { kind: 'string', id: 'string' },
	'chat/queuedMessagesReordered': { order: 'array' },
	'chat/draftChanged': {},
	'chat/isReadChanged': { isRead: 'boolean' },
	'chat/isArchivedChanged': { isArchived: 'boolean' },
	'chat/configChanged': { config: 'object' },
	'chat/inputAnswerChanged': { requestId: 'string', questionId: 'string' },
	'chat/inputCompleted': { requestId: 'string', response: 'string' },
	'chat/truncated': {},
};

function hasKind(value: unknown, kind: FieldKind): boolean {
	switch (kind) {
		case 'array': return Array.isArray(value);
		case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
		default: return typeof value === kind;
	}
}

/** Why a client's action cannot be applied to a channel of this kind, or `undefined` when it can. */
function invalidReason(kind: string | undefined, action: StateAction): string | undefined {
	const table = kind === 'session' ? SESSION_REQUIRED : kind === 'chat' ? CHAT_REQUIRED : undefined;
	if (!table) {
		return 'Clients cannot dispatch actions to this channel.';
	}
	const required = table[action.type];
	if (!required) {
		return `The action ${action.type} does not belong on a ${kind} channel.`;
	}
	const missing = Object.entries(required).find(([field, fieldKind]) => !hasKind((action as unknown as Record<string, unknown>)[field], fieldKind));
	return missing ? `The action ${action.type} needs ${missing[0]} as ${missing[1]}.` : undefined;
}

/** What the host hands a hook when a client's action has been applied. */
export interface ClientActionEvent {
	readonly connection: AhpConnection;
	readonly session: string;
	readonly chat: string;
	readonly action: StateAction;
	readonly envelope: ActionEnvelope;
}

export type ClientActionHook = (event: ClientActionEvent) => void | Promise<void>;

/**
 * Where the turn logic plugs in; each is called once the reducer has applied the client's action.
 * The host does not wait for a hook: it may run as long as it likes (a hook can drive a whole turn)
 * and the same client's next action is still applied meanwhile. A hook that throws or rejects is logged only.
 */
export interface SessionHooks {
	/** Called before the reducer sees a client's action; a reason refuses the action, which is then not applied. */
	check?(event: Omit<ClientActionEvent, 'envelope'>): string | undefined;
	/** Called when a session is disposed, before its runs are closed. */
	onSessionDisposed?(session: string, chats: readonly string[]): void;
	/** Called when a client's `createChat` has added a chat; `initialMessage` is the message it was created with. */
	onChatCreated?(session: string, chat: string, initialMessage: Message | undefined): void;
	onTurnStarted?: ClientActionHook;
	onTurnCancelled?: ClientActionHook;
	onConfirmed?: ClientActionHook;
	onClientToolComplete?: ClientActionHook;
	onPendingMessageSet?: ClientActionHook;
}

const HOOK_OF: Record<string, 'onTurnStarted' | 'onTurnCancelled' | 'onConfirmed' | 'onClientToolComplete' | 'onPendingMessageSet'> = {
	'chat/pendingMessageSet': 'onPendingMessageSet',
	'chat/turnStarted': 'onTurnStarted',
	'chat/turnCancelled': 'onTurnCancelled',
	'chat/toolCallConfirmed': 'onConfirmed',
	'chat/toolCallComplete': 'onClientToolComplete',
};

/** The part of the host the sessions use. */
export interface SessionsHost {
	readonly channels: ChannelStore;
	readonly handlers: Map<string, (connection: AhpConnection, params: Record<string, unknown>) => Promise<unknown>>;
	connections(): Iterable<AhpConnection>;
}

export interface SessionsDeps {
	readonly runs: RunService;
	readonly storeDir: string;
	readonly clientFolders: ClientFolders;
	readonly log: Log;
}

const lastSegment = (folder: string): string => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

function folderOf(url: string): string | undefined {
	try {
		return fileURLToPath(url);
	} catch {
		return undefined;
	}
}

/**
 * The session config a client can choose from: the folders on offer
 * (at most 20, without duplicates). `defaultFolder` is the folder chosen when the client names none.
 */
export function sessionConfigOf(folders: string[], defaultFolder?: string): { schema: SessionConfigSchema; values: Record<string, unknown> } {
	const properties: SessionConfigSchema['properties'] = {};
	const values: Record<string, unknown> = {};

	const seen = new Set<string>();
	const chips: Array<{ url: string; folder: string }> = [];
	for (const folder of folders) {
		const url = pathToFileURL(folder).href;
		if (!seen.has(url) && chips.length < MAX_FOLDERS) {
			seen.add(url);
			chips.push({ url, folder });
		}
	}
	if (chips.length > 0) {
		properties.folder = {
			type: 'string',
			title: 'Folder',
			enum: chips.map(chip => chip.url),
			enumLabels: chips.map(chip => lastSegment(chip.folder)),
			enumDescriptions: chips.map(chip => chip.folder),
		};
	}
	if (defaultFolder !== undefined) {
		values.folder = pathToFileURL(defaultFolder).href;
		if (properties.folder) {
			properties.folder.default = values.folder;
		}
	}
	return { schema: { type: 'object', properties, required: [] }, values };
}

interface Entry {
	readonly resource: string;
	readonly createdAt: string;
	readonly order: number;
	readonly chats: string[];
	readonly terminals: string[];
	readonly runs: Record<string, StoredRun>;
	/** The hash of each edit text, by the URI it is served under; the texts are files in the store. */
	readonly contents: Record<string, string>;
	/** The names of the approval and mode pickers, fixed when the session is created. */
	readonly pickers: PickerNames;
}

/** Adds the two pickers, under `names`, to a session config with their defaults chosen. */
function withPickers(config: { schema: SessionConfigSchema; values: Record<string, unknown> }, names: PickerNames): { schema: SessionConfigSchema; values: Record<string, unknown> } {
	const properties = pickerProperties(names);
	Object.assign(config.schema.properties, properties);
	for (const [key, property] of Object.entries(properties)) {
		config.values[key] = property.default;
	}
	return config;
}

/** Takes the chosen values of `keys` that the config's enums allow. */
function applyChosen(config: { schema: SessionConfigSchema; values: Record<string, unknown> }, chosen: Record<string, unknown>, keys: string[]): void {
	for (const key of keys) {
		if (key in chosen && config.schema.properties[key]?.enum?.includes(chosen[key] as never)) {
			config.values[key] = chosen[key];
		}
	}
}

/** The AHP sessions: their channels, the store behind them, and the methods that create and read them. */
export class Sessions {
	/** Set by the turn logic; every hook is a no-op until then. */
	readonly hooks: SessionHooks = {};
	private readonly store: AhpSessionStore;
	private readonly plugins: PluginLoader;
	private readonly entries = new Map<string, Entry>();
	/** The summary of each session as the clients were last told it, by `root/sessionAdded` or `root/sessionSummaryChanged`. */
	private readonly announced = new Map<string, SessionSummary>();
	private readonly sessionOfChat = new Map<string, string>();
	private order = 0;

	constructor(private readonly host: SessionsHost, private readonly deps: SessionsDeps) {
		this.plugins = new PluginLoader(deps.storeDir);
		this.store = new AhpSessionStore(deps.storeDir, message => deps.log(message, 'debug'));
		host.channels.onEnvelope(envelope => this.persistAfter(envelope));
	}

	register(): void {
		const { handlers } = this.host;
		handlers.set('resolveSessionConfig', (_connection, params) => Promise.resolve(this.resolveConfig(params)));
		handlers.set('createSession', (_connection, params) => Promise.resolve(this.create(params)));
		handlers.set('createChat', (_connection, params) => Promise.resolve(this.createChat(params)));
		handlers.set('listSessions', () => Promise.resolve({ items: this.list() }));
		handlers.set('fetchTurns', (_connection, params) => Promise.resolve(this.fetchTurns(params)));
		handlers.set('disposeSession', (_connection, params) => this.dispose(params));
		handlers.set('dispatchAction', (connection, params) => this.dispatch(connection, params));
	}

	/** Resolves each active client's plugins using that client's connection. */
	async loadPlugins(state: SessionState | undefined): Promise<LoadedPlugins> {
		const all: LoadedPlugins = { folders: [], rules: [], report: [] };
		for (const client of state?.activeClients ?? []) {
			const customizations = client.customizations ?? [];
			if (customizations.length === 0) { continue; }
			// A reconnecting client may still have its old socket open; the newest one is the live one.
			const conn = [...this.host.connections()].reverse().find(candidate => candidate.clientId === client.clientId);
			if (!conn) {
				all.report.push(...customizations.map(item => ({ ...item, clientId: client.clientId, load: { kind: 'error' as const, message: 'Client is disconnected.' } } as unknown as LoadedPlugins['report'][number])));
				continue;
			}
			const loaded = await this.plugins.load(conn, customizations);
			all.folders.push(...loaded.folders);
			all.rules.push(...loaded.rules);
			all.report.push(...loaded.report.map(item => ({ ...item, clientId: client.clientId })));
		}
		return all;
	}

	/** The run a chat uses, if one has been recorded. */
	runOf(chat: string): StoredRun | undefined {
		const session = this.sessionOfChat.get(chat);
		return session === undefined ? undefined : this.entries.get(session)?.runs[chat];
	}

	/** Records the run a chat uses, or forgets it with `undefined`, and writes the session. */
	setRun(chat: string, run: StoredRun | undefined): void {
		const session = this.sessionOfChat.get(chat);
		const entry = session === undefined ? undefined : this.entries.get(session);
		if (!entry || session === undefined) {
			return;
		}
		if (run) {
			entry.runs[chat] = run;
		} else {
			delete entry.runs[chat];
		}
		this.persist(session);
	}

	/** Adds a chat to the session of `parentChat` and tells its clients. */
	addChat(parentChat: string, chat: ChatState): void {
		const session = this.sessionOfChat.get(parentChat);
		if (session !== undefined) {
			this.attachChat(session, chat);
		}
	}

	/** Adds a chat a client could have made itself (origin `user`, idle) to the session and tells its clients; returns its URI. */
	addPeerChat(session: string, options: { resource: string; title?: string; config?: Record<string, unknown> }): string {
		const state = this.host.channels.state<SessionState>(session);
		if (!this.entries.has(session) || !state) {
			throw new RpcError(INVALID_PARAMS, `Unknown session ${session}`);
		}
		if (this.host.channels.has(options.resource)) {
			throw new RpcError(INVALID_PARAMS, `The chat ${options.resource} already exists.`);
		}
		const chat = {
			resource: options.resource, title: options.title ?? 'New chat', status: 1, modifiedAt: new Date().toISOString(),
			origin: { kind: 'user' }, provider: HUB_PROVIDER, workingDirectories: [...(state.workingDirectories ?? [])], turns: [],
			config: { values: options.config ?? {} },
		} as unknown as ChatState;
		this.attachChat(session, chat);
		return options.resource;
	}

	private attachChat(session: string, chat: ChatState): void {
		const entry = this.entries.get(session);
		if (!entry) {
			return;
		}
		this.host.channels.create(chat.resource, 'chat', chat);
		entry.chats.push(chat.resource);
		this.sessionOfChat.set(chat.resource, session);
		const summary = {
			resource: chat.resource, title: chat.title, status: chat.status, modifiedAt: chat.modifiedAt, origin: chat.origin,
			...(chat.interactivity === undefined ? {} : { interactivity: chat.interactivity }),
			...(chat.provider === undefined ? {} : { provider: chat.provider }),
			...(chat.workingDirectories === undefined ? {} : { workingDirectories: chat.workingDirectories }),
		};
		this.host.channels.apply(session, { type: 'session/chatAdded', summary } as unknown as StateAction);
	}

	private createChat(params: Record<string, unknown>): null {
		const { channel, chat, source, workingDirectories, provider, title, initialMessage } = params;
		if (typeof channel !== 'string' || !this.entries.has(channel)) {
			throw new RpcError(INVALID_PARAMS, `Unknown session ${String(channel)}`);
		}
		if (typeof chat !== 'string' || chat === '') {
			throw new RpcError(INVALID_PARAMS, 'createChat needs a chat.');
		}
		if (source !== undefined) {
			throw new RpcError(INVALID_PARAMS, 'The agent does not advertise fork or side chats.');
		}
		if (workingDirectories !== undefined) {
			throw new RpcError(INVALID_PARAMS, 'The agent does not advertise multiple working directories.');
		}
		if (provider !== undefined && provider !== HUB_PROVIDER) {
			throw new RpcError(INVALID_PARAMS, `No agent for provider ${String(provider)}`);
		}
		this.addPeerChat(channel, { resource: chat, ...(typeof title === 'string' && title !== '' ? { title } : {}) });
		this.persist(channel);
		if (typeof initialMessage === 'object' && initialMessage !== null) {
			this.hooks.onChatCreated?.(channel, chat, initialMessage as Message);
		}
		return null;
	}

	/** The session a chat belongs to. */
	sessionOf(chat: string): string | undefined {
		return this.sessionOfChat.get(chat);
	}

	/** Keeps an edit text in a file of the store and returns the URI it is served under; save the session with `persist`. */
	storeContent(session: string, text: string): string | undefined {
		const entry = this.entries.get(session);
		if (!entry) {
			return undefined;
		}
		try {
			const hash = this.store.writeContent(session, text);
			const uri = `${CONTENT_SCHEME}/${session.replace(/^[^:]+:\/*/, '')}/${Object.keys(entry.contents).length}`;
			entry.contents[uri] = hash;
			return uri;
		} catch (error) {
			this.deps.log(`Could not store an edit text of ${session}: ${error instanceof Error ? error.message : String(error)}`, 'warn');
			return undefined;
		}
	}

	/** The text stored under a content URI, from whichever session holds it. */
	contentOf(uri: string): string | undefined {
		for (const entry of this.entries.values()) {
			if (Object.prototype.hasOwnProperty.call(entry.contents, uri)) {
				return this.store.readContent(entry.resource, entry.contents[uri]);
			}
		}
		return undefined;
	}

	/** The working folders of every session, as paths. */
	folders(): string[] {
		return [...this.entries.keys()].flatMap(session => this.host.channels.state<SessionState>(session)?.workingDirectories ?? []).flatMap(url => folderOf(url) ?? []);
	}

	/** Keeps a terminal channel with the session, so it is stored with it and goes when it does. */
	addTerminal(session: string, terminal: string): void {
		const entry = this.entries.get(session);
		if (entry && !entry.terminals.includes(terminal)) {
			entry.terminals.push(terminal);
		}
	}

	/** Writes the session's present state to the store. */
	persist(session: string): void {
		const entry = this.entries.get(session);
		const state = this.host.channels.state<SessionState>(session);
		if (!entry || !state) {
			return;
		}
		const record: StoredSession = {
			resource: session,
			createdAt: entry.createdAt,
			session: state,
			chats: entry.chats.flatMap(chat => this.host.channels.state<ChatState>(chat) ?? []),
			terminals: Object.fromEntries(entry.terminals.flatMap(uri => {
				const terminal = this.host.channels.state<TerminalState>(uri);
				return terminal ? [[uri, terminal] as const] : [];
			})),
			runs: entry.runs,
			contents: {},
			blobs: entry.contents,
			pickers: entry.pickers,
		};
		try {
			this.store.save(record);
		} catch (error) {
			this.deps.log(`Could not store the session ${session}: ${error instanceof Error ? error.message : String(error)}`, 'warn');
		}
	}

	/** Loads every stored session; a turn the last run left open ends as an error. Needs the reducers. */
	restore(): void {
		for (const record of this.store.all()) {
			try {
				this.restoreOne(record);
			} catch (error) {
				this.deps.log(`Could not restore the stored session ${record.resource}: ${error instanceof Error ? error.message : String(error)}`, 'debug');
			}
		}
	}

	private restoreOne(record: StoredSession): void {
		const { channels } = this.host;
		if (this.entries.has(record.resource)) {
			return;
		}
		for (const chat of record.chats) {
			chat.provider = HUB_PROVIDER;
			channels.create(chat.resource, 'chat', chat);
			this.sessionOfChat.set(chat.resource, record.resource);
			if (chat.activeTurn) {
				channels.apply(chat.resource, {
					type: 'chat/error',
					turnId: chat.activeTurn.id,
					duration: 0,
					part: { kind: 'error', error: { errorType: 'host_restarted', message: 'The hub restarted while this turn was running.' } },
				} as unknown as StateAction);
			}
		}
		for (const [uri, terminal] of Object.entries(record.terminals)) {
			// The process went with the host.
			const gone = terminal.lifecycle.status === 'exited' ? terminal : { ...terminal, lifecycle: { status: 'exited' } as TerminalState['lifecycle'] };
			channels.create(uri, 'terminal', gone);
		}
		const chats = record.chats.map(chat => channels.state<ChatState>(chat.resource) as ChatState);
		const session: SessionState = {
			...record.session,
			provider: HUB_PROVIDER,
			// The clients that were connected are gone with the process.
			activeClients: [],
			lifecycle: record.session.lifecycle === 'creating' as SessionState['lifecycle'] ? 'ready' as SessionState['lifecycle'] : record.session.lifecycle,
			chats: record.session.chats.map(summary => {
				const chat = chats.find(candidate => candidate.resource === summary.resource);
				return chat ? { ...summary, provider: HUB_PROVIDER, status: chat.status, modifiedAt: chat.modifiedAt } : { ...summary, provider: HUB_PROVIDER };
			}),
		};
		if (chats.some((chat, index) => chat.status !== record.chats[index].status && (chat.status & STATUS_ERROR) !== 0)) {
			// Only the activity part changes; the session keeps its read and archived flags.
			session.status = (session.status & ~STATUS_ACTIVITY_MASK | STATUS_ERROR) as SessionState['status'];
		}
		channels.create(record.resource, 'session', session);
		// Records written before the texts moved to files carry them inline; they move now.
		const contents: Record<string, string> = { ...record.blobs };
		for (const [uri, text] of Object.entries(record.contents)) {
			try {
				contents[uri] = this.store.writeContent(record.resource, text);
			} catch (error) {
				this.deps.log(`Could not move the edit text ${uri}: ${error instanceof Error ? error.message : String(error)}`, 'warn');
			}
		}
		this.entries.set(record.resource, {
			resource: record.resource, createdAt: record.createdAt, order: this.order++,
			chats: record.chats.map(chat => chat.resource), terminals: Object.keys(record.terminals),
			runs: record.runs, contents, pickers: record.pickers ?? NEUTRAL_PICKERS,
		});
		this.persist(record.resource);
		this.announced.set(record.resource, this.summaryOf(this.entries.get(record.resource) as Entry));
	}

	private persistAfter(envelope: ActionEnvelope): void {
		if (this.entries.has(envelope.channel)) {
			this.persist(envelope.channel);
			this.announce(envelope.channel);
			return;
		}
		const session = this.sessionOfChat.get(envelope.channel);
		if (session !== undefined && PERSISTED_CHAT_ACTIONS.has(envelope.action.type)) {
			this.persist(session);
			this.announce(session);
		}
	}

	/** Tells every client the fields of a session's summary that changed since they were last told it. */
	private announce(resource: string): void {
		const entry = this.entries.get(resource);
		const before = this.announced.get(resource);
		if (!entry || !before) {
			return;
		}
		const summary = this.summaryOf(entry);
		const changes = Object.fromEntries(Object.entries(summary).filter(([key, value]) =>
			!SUMMARY_IDENTITY.has(key) && !isDeepStrictEqual(value, (before as unknown as Record<string, unknown>)[key])));
		this.announced.set(resource, summary);
		if (Object.keys(changes).length > 0) {
			this.notify('root/sessionSummaryChanged', { channel: ROOT, session: resource, changes });
		}
	}

	/** The folders on offer: what clients report, then where stored sessions work. */
	private folderChoices(): string[] {
		const stored = [...this.entries.values()]
			.sort((a, b) => this.modifiedAtOf(b).localeCompare(this.modifiedAtOf(a)) || b.order - a.order)
			.flatMap(entry => this.host.channels.state<SessionState>(entry.resource)?.workingDirectories ?? [])
			.flatMap(url => folderOf(url) ?? []);
		return [...this.deps.clientFolders.recent(), ...stored];
	}

	private resolveConfig(params: Record<string, unknown>): { schema: SessionConfigSchema; values: Record<string, unknown> } {
		const [recent] = this.deps.clientFolders.recent();
		const resolved = withPickers(sessionConfigOf(this.folderChoices(), recent), this.deps.clientFolders.latestPickers() ?? NEUTRAL_PICKERS);
		const chosen = typeof params.config === 'object' && params.config !== null ? params.config as Record<string, unknown> : {};
		applyChosen(resolved, chosen, Object.keys(resolved.schema.properties));
		return resolved;
	}

	/** The approval the chat's config, else its session's, calls for. */
	approvalOf(chat: string): ApprovalLevel {
		const { names, chatValues, sessionValues } = this.pickerValuesOf(chat);
		return approvalOf(names, chatValues, sessionValues);
	}

	/** The mode the chat's config, else its session's, calls for. */
	modeOf(chat: string): AgentMode {
		const { names, chatValues, sessionValues } = this.pickerValuesOf(chat);
		return modeOf(names, chatValues, sessionValues);
	}

	private pickerValuesOf(chat: string): { names: PickerNames; chatValues?: Record<string, unknown>; sessionValues?: Record<string, unknown> } {
		const session = this.sessionOfChat.get(chat);
		return {
			names: (session === undefined ? undefined : this.entries.get(session)?.pickers) ?? NEUTRAL_PICKERS,
			chatValues: this.host.channels.state<ChatState>(chat)?.config?.values,
			sessionValues: session === undefined ? undefined : this.host.channels.state<SessionState>(session)?.config?.values,
		};
	}

	private create(params: Record<string, unknown>): null {
		const { channels } = this.host;
		const resource = params.channel;
		if (typeof resource !== 'string' || resource === '') {
			throw new RpcError(INVALID_PARAMS, 'createSession needs a channel.');
		}
		if (channels.has(resource)) {
			throw new RpcError(SESSION_ALREADY_EXISTS, 'Session already exists');
		}
		const provider = params.provider ?? HUB_PROVIDER;
		if (provider !== HUB_PROVIDER) {
			throw new RpcError(NO_AGENT_FOR_PROVIDER, 'No agent for provider');
		}
		const config = typeof params.config === 'object' && params.config !== null ? params.config as Record<string, unknown> : {};
		const [recent] = this.deps.clientFolders.recent();
		const workingDirectories = Array.isArray(params.workingDirectories) ? params.workingDirectories : [];
		const defaults = sessionConfigOf([], recent).values;
		const folder = [workingDirectories[0], config.folder, defaults.folder].find((candidate): candidate is string => typeof candidate === 'string' && candidate !== '');
		if (folder === undefined) {
			throw new RpcError(INVALID_PARAMS, 'Choose a folder for the session.');
		}

		// The session keeps the names it is created under.
		const pickers = this.deps.clientFolders.latestPickers() ?? NEUTRAL_PICKERS;
		const activeClients = typeof params.activeClient === 'object' && params.activeClient !== null ? [params.activeClient] : [];
		this.openSession({ resource, folder, pickers, configValues: config, activeClients });
		return null;
	}

	/**
	 * Makes a session with a default chat in the folder (a `file:` URL), tells the clients, and returns their URIs.
	 * `configValues` holds the values chosen for the two pickers; the session has the URI `resource` when given, else one of the hub's own.
	 */
	openSession(options: { folder: string; pickers: PickerNames; configValues: Record<string, unknown>; resource?: string; activeClients?: unknown[] }): { session: string; chat: string } {
		const { channels } = this.host;
		const { folder, pickers, configValues } = options;
		const resource = options.resource ?? `ahp-session:/${randomUUID()}`;
		const provider = HUB_PROVIDER;
		const folderPath = folderOf(folder);
		const resolved = withPickers(sessionConfigOf([...(folderPath === undefined ? [] : [folderPath]), ...this.folderChoices()], folderPath), pickers);
		applyChosen(resolved, configValues, [pickers.approval.key, pickers.mode.key]);
		const now = new Date().toISOString();
		const chatUri = `ahp-chat:/${randomUUID()}`;
		const chat = {
			resource: chatUri, title: 'New chat', status: 1, modifiedAt: now, origin: { kind: 'user' }, provider,
			workingDirectories: [folder], turns: [], config: { values: {} },
		} as unknown as ChatState;
		const session = {
			provider, title: 'New session', status: 1, lifecycle: 'creating', workingDirectories: [folder],
			activeClients: options.activeClients ?? [], chats: [{ resource: chatUri, title: chat.title, status: chat.status, modifiedAt: now, origin: chat.origin, provider, workingDirectories: [folder] }],
			defaultChat: chatUri, config: resolved,
		} as unknown as SessionState;

		channels.create(chatUri, 'chat', chat);
		channels.create(resource, 'session', session);
		this.entries.set(resource, { resource, createdAt: now, order: this.order++, chats: [chatUri], terminals: [], runs: {}, contents: {}, pickers });
		this.sessionOfChat.set(chatUri, resource);
		this.persist(resource);
		const summary = this.summaryOf(this.entries.get(resource) as Entry);
		this.announced.set(resource, summary);
		this.notify('root/sessionAdded', { channel: ROOT, summary });
		setImmediate(() => {
			if (this.entries.has(resource) && channels.state<SessionState>(resource)?.lifecycle === 'creating' as SessionState['lifecycle']) {
				channels.apply(resource, { type: 'session/ready' } as StateAction);
			}
		});
		return { session: resource, chat: chatUri };
	}

	private modifiedAtOf(entry: Entry): string {
		return entry.chats.reduce((latest, chat) => {
			const modified = this.host.channels.state<ChatState>(chat)?.modifiedAt ?? '';
			return modified > latest ? modified : latest;
		}, entry.createdAt);
	}

	private summaryOf(entry: Entry): SessionSummary {
		const session = this.host.channels.state<SessionState>(entry.resource) as SessionState;
		return {
			resource: entry.resource, provider: session.provider, title: session.title, status: session.status,
			...(session.activity === undefined ? {} : { activity: session.activity }),
			workingDirectories: session.workingDirectories, createdAt: entry.createdAt, modifiedAt: this.modifiedAtOf(entry),
			chats: session.chats.map(chat => ({
				resource: chat.resource, title: chat.title,
				...(chat.origin === undefined ? {} : { origin: chat.origin }),
				...(chat.interactivity === undefined ? {} : { interactivity: chat.interactivity }),
				...(chat.provider === undefined ? {} : { provider: chat.provider }),
				...(chat.status === undefined ? {} : { status: chat.status }),
				...(chat.changes === undefined ? {} : { changes: chat.changes }),
			})),
			...(session.defaultChat === undefined ? {} : { defaultChat: session.defaultChat }),
		};
	}

	private list(): SessionSummary[] {
		return [...this.entries.values()]
			.sort((a, b) => this.modifiedAtOf(b).localeCompare(this.modifiedAtOf(a)) || b.order - a.order)
			.map(entry => this.summaryOf(entry));
	}

	/** Every session, the most recently changed first, as the session tools read them. */
	records(): SessionRecord[] {
		return [...this.entries.values()]
			.sort((a, b) => this.modifiedAtOf(b).localeCompare(this.modifiedAtOf(a)) || b.order - a.order)
			.map(entry => {
				const state = this.host.channels.state<SessionState>(entry.resource) as SessionState;
				return {
					session: entry.resource, title: state.title, status: statusNameOf(state.status), workingDirectories: [...(state.workingDirectories ?? [])],
					createdAt: entry.createdAt, modifiedAt: this.modifiedAtOf(entry), archived: (state.status & STATUS_ARCHIVED) !== 0,
					chats: state.chats.map(chat => ({ chat: chat.resource, title: chat.title, main: chat.resource === state.defaultChat, status: statusNameOf(chat.status ?? 1) })),
				};
			});
	}

	/** The names the session's approval and mode pickers were created under. */
	pickersOf(session: string): PickerNames | undefined {
		return this.entries.get(session)?.pickers;
	}

	private fetchTurns(params: Record<string, unknown>): Record<string, never> {
		if (typeof params.channel !== 'string' || !this.host.channels.state<ChatState>(params.channel)) {
			throw new RpcError(NOT_FOUND, `Unknown channel ${String(params.channel)}`);
		}
		// Every turn is in the chat's state already, so the host never issues a cursor and has nothing to page.
		if (params.cursor !== undefined) {
			throw new RpcError(INVALID_PARAMS, 'There is no older page to fetch.');
		}
		return {};
	}

	/** Deletes a session the way a client's `disposeSession` does. */
	async disposeSession(resource: string): Promise<void> {
		await this.dispose({ channel: resource });
	}

	private async dispose(params: Record<string, unknown>): Promise<null> {
		const resource = params.channel;
		const entry = typeof resource === 'string' ? this.entries.get(resource) : undefined;
		if (typeof resource !== 'string' || !entry) {
			return null;
		}
		this.hooks.onSessionDisposed?.(resource, entry.chats);
		await Promise.all(Object.values(entry.runs).map(run => this.deps.runs.close(run.runId).catch((error: unknown) => {
			this.deps.log(`Could not close the run ${run.runId}: ${error instanceof Error ? error.message : String(error)}`, 'debug');
		})));
		const gone = [resource, ...entry.chats, ...entry.terminals];
		for (const uri of gone) {
			this.host.channels.delete(uri);
		}
		for (const chat of entry.chats) {
			this.sessionOfChat.delete(chat);
		}
		for (const connection of this.host.connections()) {
			for (const uri of gone) {
				connection.subscriptions.delete(uri);
			}
		}
		this.entries.delete(resource);
		this.announced.delete(resource);
		try {
			this.store.remove(resource);
		} catch (error) {
			this.deps.log(`Could not remove the stored session ${resource}: ${error instanceof Error ? error.message : String(error)}`, 'warn');
		}
		this.notify('root/sessionRemoved', { channel: ROOT, session: resource });
		return null;
	}

	private async dispatch(connection: AhpConnection, params: Record<string, unknown>): Promise<null> {
		const { channel, clientSeq, action } = params as { channel?: unknown; clientSeq?: unknown; action?: StateAction };
		if (typeof channel !== 'string' || typeof clientSeq !== 'number' || typeof action !== 'object' || action === null || typeof action.type !== 'string') {
			throw new RpcError(INVALID_PARAMS, 'dispatchAction needs a channel, a clientSeq and an action.');
		}
		const { channels } = this.host;
		if (!channels.has(channel)) {
			throw new RpcError(NOT_FOUND, `Unknown channel ${channel}`);
		}
		const origin = { clientId: connection.clientId, clientSeq };
		if (!(await loadClientDispatchable())(action)) {
			channels.reject(channel, action, origin, HOST_ONLY);
			return null;
		}
		const invalid = invalidReason(channels.kindOf(channel), action);
		if (invalid !== undefined) {
			channels.reject(channel, action, origin, invalid);
			return null;
		}
		const owner = this.sessionOfChat.get(channel);
		if (owner !== undefined && HOOK_OF[action.type]) {
			const refusal = this.refusalOf({ connection, session: owner, chat: channel, action });
			if (refusal !== undefined) {
				channels.reject(channel, action, origin, refusal);
				return null;
			}
		}
		let envelope: ActionEnvelope;
		try {
			envelope = channels.apply(channel, action, origin);
		} catch (error) {
			this.deps.log(`Could not apply ${action.type}: ${error instanceof Error ? error.message : String(error)}`, 'debug');
			channels.reject(channel, action, origin, 'The action could not be applied.');
			return null;
		}
		const hook = HOOK_OF[action.type];
		const session = this.sessionOfChat.get(channel);
		if (hook && session !== undefined) {
			const logFailure = (error: unknown): void => this.deps.log(`The ${hook} hook failed: ${error instanceof Error ? error.message : String(error)}`, 'debug');
			try {
				Promise.resolve(this.hooks[hook]?.({ connection, session, chat: channel, action, envelope })).catch(logFailure);
			} catch (error) {
				logFailure(error);
			}
		}
		return null;
	}

	private refusalOf(event: Omit<ClientActionEvent, 'envelope'>): string | undefined {
		try {
			return this.hooks.check?.(event);
		} catch (error) {
			this.deps.log(`The check hook failed: ${error instanceof Error ? error.message : String(error)}`, 'debug');
			return 'The action could not be checked.';
		}
	}

	private notify(method: string, params: object): void {
		for (const connection of this.host.connections()) {
			connection.notify(method, params);
		}
	}
}
