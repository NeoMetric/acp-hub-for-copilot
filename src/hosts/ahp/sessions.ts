/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ClientFolders } from '../../core/clientFolders';
import type { RunService } from '../../engine/agentRuns/RunService';
import type { ChannelStore } from './channels';
import { INVALID_PARAMS, NOT_FOUND, RpcError, type AhpConnection } from './connection';
import {
	loadClientDispatchable, ROOT, type ActionEnvelope, type ChatState, type SessionConfigSchema, type SessionState,
	type SessionSummary, type StateAction, type TerminalState
} from './protocol';
import { AhpSessionStore, type StoredRun, type StoredSession } from './sessionStore';

type Log = (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => void;

const MAX_FOLDERS = 20;
const SESSION_ALREADY_EXISTS = -32003;
const NO_AGENT_FOR_PROVIDER = -32002;
const HOST_ONLY = 'Only the host sends this action.';

/** The chat actions after which a session is written to the store; deltas and the like are left out. */
const PERSISTED_CHAT_ACTIONS = new Set(['chat/turnStarted', 'chat/turnComplete', 'chat/turnCancelled', 'chat/error', 'chat/turnsLoaded']);

/** What the host hands a hook when a client's action has been applied. */
export interface ClientActionEvent {
	readonly connection: AhpConnection;
	readonly session: string;
	readonly chat: string;
	readonly action: StateAction;
	readonly envelope: ActionEnvelope;
}

export type ClientActionHook = (event: ClientActionEvent) => void | Promise<void>;

/** Where the turn logic plugs in; each is called once the reducer has applied the client's action. */
export interface SessionHooks {
	onTurnStarted?: ClientActionHook;
	onTurnCancelled?: ClientActionHook;
	onConfirmed?: ClientActionHook;
	onClientToolComplete?: ClientActionHook;
}

const HOOK_OF: Record<string, keyof SessionHooks> = {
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
 * The session config a client can choose from: the target's presets, and the folders on offer
 * (at most 20, without duplicates). `defaultFolder` is the folder chosen when the client names none.
 */
export function sessionConfigOf(provider: string, runs: RunService, folders: string[], defaultFolder?: string): { schema: SessionConfigSchema; values: Record<string, unknown> } {
	const options = runs.options();
	const offered = options.agents.find(agent => agent.key === provider)?.presets ?? [];
	const names = new Map(options.presets.map(preset => [preset.id, preset.name]));
	const preset = offered.includes('agent-tools') ? 'agent-tools' : 'client-tools';
	const properties: SessionConfigSchema['properties'] = {
		preset: { type: 'string', title: 'Preset', enum: offered, enumLabels: offered.map(id => names.get(id) ?? id), default: preset },
	};
	const values: Record<string, unknown> = { preset };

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
	readonly contents: Record<string, string>;
}

/** The AHP sessions: their channels, the store behind them, and the methods that create and read them. */
export class Sessions {
	/** Set by the turn logic; every hook is a no-op until then. */
	readonly hooks: SessionHooks = {};
	private readonly store: AhpSessionStore;
	private readonly entries = new Map<string, Entry>();
	private readonly sessionOfChat = new Map<string, string>();
	private order = 0;

	constructor(private readonly host: SessionsHost, private readonly deps: SessionsDeps) {
		this.store = new AhpSessionStore(deps.storeDir, message => deps.log(message, 'debug'));
		host.channels.onEnvelope(envelope => this.persistAfter(envelope));
	}

	register(): void {
		const { handlers } = this.host;
		handlers.set('resolveSessionConfig', (_connection, params) => Promise.resolve(this.resolveConfig(params)));
		handlers.set('createSession', (_connection, params) => Promise.resolve(this.create(params)));
		handlers.set('listSessions', () => Promise.resolve({ items: this.list() }));
		handlers.set('fetchTurns', (_connection, params) => Promise.resolve(this.fetchTurns(params)));
		handlers.set('disposeSession', (_connection, params) => this.dispose(params));
		handlers.set('dispatchAction', (connection, params) => this.dispatch(connection, params));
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

	/** The session a chat belongs to. */
	sessionOf(chat: string): string | undefined {
		return this.sessionOfChat.get(chat);
	}

	/** The edit texts kept with a session, by the URI they are served under; changes are saved with `persist`. */
	contentsOf(session: string): Record<string, string> | undefined {
		return this.entries.get(session)?.contents;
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
			contents: entry.contents,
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
			channels.create(uri, 'terminal', terminal);
		}
		const chats = record.chats.map(chat => channels.state<ChatState>(chat.resource) as ChatState);
		const session: SessionState = {
			...record.session,
			// The clients that were connected are gone with the process.
			activeClients: [],
			lifecycle: record.session.lifecycle === 'creating' as SessionState['lifecycle'] ? 'ready' as SessionState['lifecycle'] : record.session.lifecycle,
			chats: record.session.chats.map(summary => {
				const chat = chats.find(candidate => candidate.resource === summary.resource);
				return chat ? { ...summary, status: chat.status, modifiedAt: chat.modifiedAt } : summary;
			}),
		};
		if (chats.some((chat, index) => chat.status !== record.chats[index].status)) {
			session.status = chats.find(chat => chat.status === 2 as ChatState['status'])?.status ?? session.status;
		}
		channels.create(record.resource, 'session', session);
		this.entries.set(record.resource, {
			resource: record.resource, createdAt: record.createdAt, order: this.order++,
			chats: record.chats.map(chat => chat.resource), terminals: Object.keys(record.terminals),
			runs: record.runs, contents: record.contents,
		});
		this.persist(record.resource);
	}

	private persistAfter(envelope: ActionEnvelope): void {
		if (this.entries.has(envelope.channel)) {
			this.persist(envelope.channel);
			return;
		}
		const session = this.sessionOfChat.get(envelope.channel);
		if (session !== undefined && PERSISTED_CHAT_ACTIONS.has(envelope.action.type)) {
			this.persist(session);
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
		const provider = typeof params.provider === 'string' ? params.provider : this.deps.runs.options().agents[0]?.key ?? '';
		const [recent] = this.deps.clientFolders.recent();
		const resolved = sessionConfigOf(provider, this.deps.runs, this.folderChoices(), recent);
		const chosen = typeof params.config === 'object' && params.config !== null ? params.config as Record<string, unknown> : {};
		for (const key of Object.keys(resolved.schema.properties)) {
			const allowed = resolved.schema.properties[key].enum;
			if (key in chosen && allowed?.includes(chosen[key] as never)) {
				resolved.values[key] = chosen[key];
			}
		}
		return resolved;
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
		const targets = this.deps.runs.options().agents;
		const provider = typeof params.provider === 'string' ? params.provider : targets[0]?.key;
		if (provider === undefined || !targets.some(target => target.key === provider)) {
			throw new RpcError(NO_AGENT_FOR_PROVIDER, 'No agent for provider');
		}
		const config = typeof params.config === 'object' && params.config !== null ? params.config as Record<string, unknown> : {};
		const [recent] = this.deps.clientFolders.recent();
		const workingDirectories = Array.isArray(params.workingDirectories) ? params.workingDirectories : [];
		const defaults = sessionConfigOf(provider, this.deps.runs, [], recent).values;
		const folder = [workingDirectories[0], config.folder, defaults.folder].find((candidate): candidate is string => typeof candidate === 'string' && candidate !== '');
		if (folder === undefined) {
			throw new RpcError(INVALID_PARAMS, 'Choose a folder for the session.');
		}
		const offered = sessionConfigOf(provider, this.deps.runs, [], undefined).schema.properties.preset.enum ?? [];
		if (config.preset !== undefined && !offered.includes(config.preset as never)) {
			throw new RpcError(INVALID_PARAMS, `The agent does not offer the preset "${String(config.preset)}".`);
		}

		const folderPath = folderOf(folder);
		const resolved = sessionConfigOf(provider, this.deps.runs, [...(folderPath === undefined ? [] : [folderPath]), ...this.folderChoices()], folderPath);
		resolved.values.preset = config.preset ?? resolved.values.preset;
		const now = new Date().toISOString();
		const chatUri = `ahp-chat:/${randomUUID()}`;
		const chat = {
			resource: chatUri, title: 'New chat', status: 1, modifiedAt: now, origin: { kind: 'user' }, provider,
			workingDirectories: [folder], turns: [],
		} as unknown as ChatState;
		const activeClient = typeof params.activeClient === 'object' && params.activeClient !== null ? [params.activeClient] : [];
		const session = {
			provider, title: 'New session', status: 1, lifecycle: 'creating', workingDirectories: [folder],
			activeClients: activeClient, chats: [{ resource: chatUri, title: chat.title, status: chat.status, modifiedAt: now, origin: chat.origin, provider, workingDirectories: [folder] }],
			defaultChat: chatUri, config: resolved,
		} as unknown as SessionState;

		channels.create(chatUri, 'chat', chat);
		channels.create(resource, 'session', session);
		this.entries.set(resource, { resource, createdAt: now, order: this.order++, chats: [chatUri], terminals: [], runs: {}, contents: {} });
		this.sessionOfChat.set(chatUri, resource);
		this.persist(resource);
		this.notify('root/sessionAdded', { channel: ROOT, summary: this.summaryOf(this.entries.get(resource) as Entry) });
		setImmediate(() => {
			if (this.entries.has(resource) && channels.state<SessionState>(resource)?.lifecycle === 'creating' as SessionState['lifecycle']) {
				channels.apply(resource, { type: 'session/ready' } as StateAction);
			}
		});
		return null;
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
		};
	}

	private list(): SessionSummary[] {
		return [...this.entries.values()]
			.sort((a, b) => this.modifiedAtOf(b).localeCompare(this.modifiedAtOf(a)) || b.order - a.order)
			.map(entry => this.summaryOf(entry));
	}

	private fetchTurns(params: Record<string, unknown>): { turns: ChatState['turns'] } {
		const chat = typeof params.channel === 'string' ? this.host.channels.state<ChatState>(params.channel) : undefined;
		if (!chat) {
			throw new RpcError(NOT_FOUND, `Unknown channel ${String(params.channel)}`);
		}
		// Every turn is in the chat's state already, so there is never an older page to load.
		return { turns: chat.turns };
	}

	private async dispose(params: Record<string, unknown>): Promise<null> {
		const resource = params.channel;
		const entry = typeof resource === 'string' ? this.entries.get(resource) : undefined;
		if (typeof resource !== 'string' || !entry) {
			return null;
		}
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
		this.store.remove(resource);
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
		const envelope = channels.apply(channel, action, origin);
		const hook = HOOK_OF[action.type];
		const session = this.sessionOfChat.get(channel);
		if (hook && session !== undefined) {
			try {
				await this.hooks[hook]?.({ connection, session, chat: channel, action, envelope });
			} catch (error) {
				this.deps.log(`The ${hook} hook failed: ${error instanceof Error ? error.message : String(error)}`, 'warn');
			}
		}
		return null;
	}

	private notify(method: string, params: object): void {
		for (const connection of this.host.connections()) {
			connection.notify(method, params);
		}
	}
}
