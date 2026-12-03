/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
import type { RawData, WebSocket } from 'ws';
import type { ClientFolders } from '../../core/clientFolders';
import type { RunService } from '../../engine/agentRuns/RunService';
import { ChannelStore } from './channels';
import {
	AhpConnection, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, NOT_FOUND, PARSE_ERROR,
	RpcError, UNSUPPORTED_PROTOCOL_VERSION, type RpcMessage
} from './connection';
import { ContextWindows } from './contextWindows';
import { loadReducers, negotiateVersion, ROOT, SUPPORTED_VERSIONS, type ActionEnvelope, type Reducers, type RootState } from './protocol';
import { Resources } from './resources';
import { initialRootState, rootAgentsOf } from './rootState';
import { sessionToolGroup } from './sessionToolGroup';
import { Sessions } from './sessions';
import { TurnFlow } from './turnFlow';

declare const __ACP_HUB_VERSION__: string | undefined;
const VERSION = typeof __ACP_HUB_VERSION__ === 'undefined' ? 'dev' : __ACP_HUB_VERSION__;

const ROOT_REFRESH_MS = 30_000;

type Log = (message: string, level?: 'debug' | 'info' | 'warn' | 'error') => void;

export interface AhpDeps {
	readonly runs: RunService;
	readonly token?: string;
	readonly storeDir: string;
	readonly clientFolders: ClientFolders;
	readonly log: Log;
}

export type AhpHandler = (connection: AhpConnection, params: Record<string, unknown>) => Promise<unknown>;

export interface AhpHost {
	readonly channels: ChannelStore;
	/** Methods beyond the protocol's own handshake, by name; a request or a notification may reach one. */
	readonly handlers: Map<string, AhpHandler>;
	/** The sessions, with the hooks the turn logic sets. */
	readonly sessions: Sessions;
	/** The turn flow, which starts turns and consumes queued messages. */
	readonly turns: TurnFlow;
	/** Sends the envelope to every connection that follows its channel. */
	broadcast(envelope: ActionEnvelope): void;
	connections(): Iterable<AhpConnection>;
	dispose(): Promise<void>;
}

type Reduce = (state: never, action: never, log?: (message: string) => void) => never;

/** The channels and the methods of the protocol, over the sockets an endpoint hands it. */
export class Host implements AhpHost {
	readonly channels: ChannelStore;
	readonly handlers = new Map<string, AhpHandler>();
	readonly sessions: Sessions;
	readonly turns: TurnFlow;
	private readonly live = new Set<AhpConnection>();
	private readonly ready: Promise<void>;
	private readonly timer: NodeJS.Timeout;
	private loaded: Reducers | undefined;
	private readonly windows = new ContextWindows();
	private readonly unregisterSessions: () => void;

	constructor(private readonly deps: AhpDeps) {
		// The store wants its reducers at construction, and they come from an ESM package that loads
		// asynchronously; frames wait on `ready`, so none is reduced before they are there.
		const reducer = (kind: keyof Reducers): Reduce => (state, action, log) => {
			if (!this.loaded) {
				throw new Error('The protocol reducers are not loaded yet.');
			}
			return (this.loaded[kind] as unknown as Reduce)(state, action, log);
		};
		this.channels = new ChannelStore(
			{ root: reducer('root'), session: reducer('session'), chat: reducer('chat'), terminal: reducer('terminal') } as unknown as Reducers,
			undefined,
			message => deps.log(message, 'debug')
		);
		this.channels.create(ROOT, 'root', initialRootState(deps.runs, this.windows));
		this.channels.onEnvelope(envelope => this.broadcast(envelope));
		this.sessions = new Sessions(this, deps);
		this.sessions.register();
		new Resources(this.sessions).register(this.handlers);
		this.turns = new TurnFlow(this.sessions, this.channels, deps.runs, deps.log, (model, size) => {
			// A size that is already known changes nothing, so a repeating agent does not refresh the root again.
			if (this.windows.learn(model, size)) {
				try {
					this.refreshRoot();
				} catch (error) {
					deps.log(`Could not refresh the agents: ${error instanceof Error ? error.message : String(error)}`, 'warn');
				}
			}
		});
		this.turns.install();
		this.unregisterSessions = deps.runs.hubGroups.register(sessionToolGroup({ sessions: this.sessions, turns: this.turns, channels: this.channels, runs: deps.runs, log: deps.log }));
		// Stored sessions come back as soon as the reducers are there, so no frame sees a half-restored host.
		this.ready = loadReducers().then(reducers => {
			this.loaded = reducers;
			this.sessions.restore();
		});
		this.ready.catch(error => deps.log(`Could not load the protocol reducers: ${error instanceof Error ? error.message : String(error)}`, 'error'));
		this.timer = setInterval(() => {
			// A throw here would reach the shared server as an uncaught exception.
			if (!this.loaded) {
				return;
			}
			try {
				this.refreshRoot();
			} catch (error) {
				deps.log(`Could not refresh the agents: ${error instanceof Error ? error.message : String(error)}`, 'warn');
			}
		}, ROOT_REFRESH_MS);
		this.timer.unref();
	}

	broadcast(envelope: ActionEnvelope): void {
		for (const connection of this.live) {
			if (connection.subscriptions.has(envelope.channel)) {
				connection.notify('action', envelope);
			}
		}
	}

	connections(): Iterable<AhpConnection> {
		return this.live;
	}

	dispose(): Promise<void> {
		clearInterval(this.timer);
		this.unregisterSessions();
		this.turns.dispose();
		for (const connection of [...this.live]) {
			connection.close();
		}
		this.live.clear();
		return Promise.resolve();
	}

	/** Serves one socket the endpoint has accepted. */
	accept(ws: WebSocket): void {
		const connection = new AhpConnection(ws);
		this.live.add(connection);
		connection.onClose(() => { this.live.delete(connection); });
		// Frames are handled one after another, so a reply never overtakes the one before it.
		let queue = this.ready.catch(() => undefined);
		ws.on('message', (data: RawData) => {
			queue = queue.then(() => this.receive(connection, data.toString()));
		});
	}

	private async receive(connection: AhpConnection, text: string): Promise<void> {
		let message: RpcMessage;
		try {
			message = JSON.parse(text) as RpcMessage;
		} catch {
			connection.fail(null, new RpcError(PARSE_ERROR, 'The frame is not valid JSON.'));
			return;
		}
		if (typeof message !== 'object' || message === null) {
			connection.fail(null, new RpcError(INVALID_REQUEST, 'The frame is not a JSON-RPC message.'));
			return;
		}
		if (connection.settle(message) || typeof message.method !== 'string') {
			return;
		}
		const params = (typeof message.params === 'object' && message.params !== null ? message.params : {}) as Record<string, unknown>;
		const id = message.id ?? undefined;
		try {
			const result = await this.dispatch(connection, message.method, params);
			if (id !== undefined) {
				connection.respond(id, result);
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			if (id !== undefined) {
				connection.fail(id, error instanceof RpcError ? error : new RpcError(INTERNAL_ERROR, reason));
			} else {
				this.deps.log(`The notification ${message.method} failed: ${reason}`, 'warn');
			}
		}
	}

	private async dispatch(connection: AhpConnection, method: string, params: Record<string, unknown>): Promise<unknown> {
		switch (method) {
			case 'initialize': return this.initialize(connection, params);
			case 'reconnect': return this.reconnect(connection, params);
			case 'ping': return null;
			case 'subscribe': return this.subscribe(connection, params);
			case 'unsubscribe': return this.unsubscribe(connection, params);
		}
		const handler = this.handlers.get(method);
		if (!handler) {
			throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
		}
		return handler(connection, params);
	}

	/** Re-reads the agents and their models; a change reaches the clients as `root/agentsChanged`. */
	private refreshRoot(): void {
		const agents = rootAgentsOf(this.deps.runs, this.windows);
		if (JSON.stringify(agents) !== JSON.stringify(this.channels.state<RootState>(ROOT)?.agents)) {
			this.channels.apply(ROOT, { type: 'root/agentsChanged', agents } as never);
		}
	}

	private initialize(connection: AhpConnection, params: Record<string, unknown>): unknown {
		const offered = Array.isArray(params.protocolVersions) ? params.protocolVersions.filter((version): version is string => typeof version === 'string') : [];
		const protocolVersion = negotiateVersion(offered);
		if (protocolVersion === undefined) {
			throw new RpcError(UNSUPPORTED_PROTOCOL_VERSION, 'None of the offered protocol versions is supported.', { supportedVersions: [...SUPPORTED_VERSIONS] });
		}
		if (typeof params.clientId !== 'string') {
			throw new RpcError(INVALID_PARAMS, 'initialize needs a clientId.');
		}
		connection.clientId = params.clientId;
		try {
			this.refreshRoot();
		} catch (error) {
			// The client still gets the agents the host last knew.
			this.deps.log(`Could not refresh the agents: ${error instanceof Error ? error.message : String(error)}`, 'warn');
		}
		const requested = Array.isArray(params.initialSubscriptions) ? params.initialSubscriptions.filter((uri): uri is string => typeof uri === 'string') : [];
		const followed = requested.filter(uri => this.channels.has(uri));
		for (const uri of followed) {
			connection.subscriptions.add(uri);
		}
		return {
			protocolVersion,
			serverSeq: this.channels.serverSeq,
			serverInfo: { name: 'acp-hub', version: VERSION },
			environment: { pathStyle: process.platform === 'win32' ? 'windows' : 'posix' },
			defaultDirectory: pathToFileURL(os.homedir()).href,
			snapshots: followed.map(uri => this.channels.snapshot(uri)),
		};
	}

	private reconnect(connection: AhpConnection, params: Record<string, unknown>): unknown {
		if (typeof params.clientId !== 'string' || typeof params.lastSeenServerSeq !== 'number') {
			throw new RpcError(INVALID_PARAMS, 'reconnect needs a clientId and lastSeenServerSeq.');
		}
		connection.clientId = params.clientId;
		const requested = Array.isArray(params.subscriptions) ? params.subscriptions.filter((uri): uri is string => typeof uri === 'string') : [];
		const followed = requested.filter(uri => this.channels.has(uri));
		const missing = requested.filter(uri => !this.channels.has(uri));
		for (const uri of followed) {
			connection.subscriptions.add(uri);
		}
		// A client ahead of the server saw a server that has since restarted; it starts over from snapshots.
		const actions = params.lastSeenServerSeq > this.channels.serverSeq ? undefined : this.channels.actionsAfter(params.lastSeenServerSeq, new Set(followed));
		if (actions === undefined) {
			return { type: 'snapshot', snapshots: followed.map(uri => this.channels.snapshot(uri)) };
		}
		return { type: 'replay', actions, missing };
	}

	private subscribe(connection: AhpConnection, params: Record<string, unknown>): unknown {
		const channel = params.channel;
		if (typeof channel !== 'string') {
			throw new RpcError(INVALID_PARAMS, 'subscribe needs a channel.');
		}
		if (!this.channels.has(channel)) {
			throw new RpcError(NOT_FOUND, `Unknown channel ${channel}`);
		}
		connection.subscriptions.add(channel);
		// Windowed delivery (`flowControl`) is not taken up, so the client gets an ordinary result.
		return { snapshot: this.channels.snapshot(channel) };
	}

	private unsubscribe(connection: AhpConnection, params: Record<string, unknown>): unknown {
		if (typeof params.channel === 'string') {
			connection.subscriptions.delete(params.channel);
		}
		return null;
	}
}
