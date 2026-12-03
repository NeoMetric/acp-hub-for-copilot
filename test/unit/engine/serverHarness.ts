/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import type * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HeadlessComposition } from '../../../src/composition/headless';
import type { AgentAdapter, LaunchContext, ModelPolicy } from '../../../src/core/adapter';
import { ClientFolders } from '../../../src/core/clientFolders';
import type { CancellationToken } from '../../../src/engine/acp/emitter';
import type { SubagentModel } from '../../../src/engine/agentRuns/subagentTools';
import type { AhpHost } from '../../../src/hosts/ahp/host';
import { RunService } from '../../../src/engine/agentRuns/RunService';
import { NativeClient } from '../../../src/engine/agentRuns/nativeClient';
import { RunLogStore } from '../../../src/engine/agentRuns/runLog';
import type { RunAgent } from '../../../src/engine/agentRuns/nativeAgents';
import { resolveRunTarget, runTargetsOf, type RunTargetSource } from '../../../src/engine/agentRuns/targets';
import { ChatService } from '../../../src/engine/chat/ChatService';
import type { ToolBridge } from '../../../src/engine/chat/types';
import { McpBridge } from '../../../src/engine/mcp/bridge';
import type { Part } from '../../../src/engine/model/chat';
import { createHeadlessHost, type HeadlessHost } from '../../../src/hosts/http/host';
import { createServer, MODEL_CREATED } from '../../../src/hosts/http/server';
import type { PrefixOwner } from '../../../src/core/accountNames';
import type { ProviderAdapter } from '../../../src/core/provider';
import type { ProviderRecord } from '../../../src/core/providerRecords';
import { ModelNames } from '../../../src/engine/models/modelNames';
import { ProviderCatalog } from '../../../src/engine/providers/catalog';
import { ProviderDirectory } from '../../../src/engine/providers/directory';
import type { ProviderRuntime } from '../../../src/engine/providers/runtime';

export const MOCK_AGENT = path.resolve(__dirname, '..', '..', 'fixtures', 'mock-acp-agent.cjs');
export const NO_LOG = (): void => undefined;

/** The context window the mock agent's models advertise. */
export const MOCK_WINDOW = 200_000;
/** The output share of that window. */
export const MOCK_MAX_OUTPUT = 8_000;

/** How the mock agent's models are described in the picker. */
export const MOCK_POLICY: ModelPolicy = {
	detail: 'Mock ACP',
	familyOf: value => `${value} family`,
	contextWindowOf: () => MOCK_WINDOW,
	maxOutputTokens: MOCK_MAX_OUTPUT,
	effortConfigId: 'effort',
	effortLabel: value => value.charAt(0).toUpperCase() + value.slice(1),
	effortDescription: value => `about ${value}`,
	defaultEffort: levels => levels.includes('medium') ? 'medium' : levels[0],
	fallbackTooltip: name => `The ${name} model of the mock agent.`,
	thinkingDescription: 'How long the model thinks before it answers.',
};

export interface MockAgentOptions {
	/** The id the server publishes the agent under; `mock` by default. */
	readonly id?: string;
	/** What the picker metadata comes from; {@link MOCK_POLICY} by default. */
	readonly modelPolicy?: ModelPolicy;
	/** Extra environment for the agent's process, such as the fixture's mode. */
	readonly env?: Record<string, string>;
	/** What the adapter makes of the models the agent offers, when it does. */
	readonly listModels?: AgentAdapter['listModels'];
}

/** The mock ACP agent, which streams "hello" and ends its turn. */
export function mockAdapter(options: MockAgentOptions = {}): AgentAdapter {
	const id = options.id ?? 'mock';
	return {
		id,
		displayName: id,
		vendor: `acphub-${id}`,
		install: { kind: 'existing-cli', command: 'node' },
		launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: { MOCK_ACP_MODE: 'normal', ...options.env } }),
		auth: [],
		settings: [],
		modelPolicy: options.modelPolicy ?? MOCK_POLICY,
		listModels: options.listModels,
	};
}

/** The engine's loopback bridge as the host sees it: a call reaches the request that owns it. */
function toolsOver(loopback: McpBridge): ToolBridge {
	return {
		registerSession: (tools, execute, options) => loopback.registerSession(tools, async (name, input, token) => {
			const result = await execute(name, input, signalOf(token));
			return result && { content: result.content.map(toBridgePart), isError: result.isError };
		}, options),
		updateTools: (token, tools) => loopback.updateTools(token, tools),
		unregisterSession: token => loopback.unregisterSession(token),
	};
}

/** A neutral part as the bridge hands it to the agent: its text, or an image's bytes. */
function toBridgePart(part: Part): unknown {
	return part.type === 'text' ? part.text : part;
}

/** A cancellation the engine reports as the plain signal the rest of the engine watches. */
function signalOf(token: CancellationToken): AbortSignal {
	const controller = new AbortController();
	if (token.isCancellationRequested) {
		controller.abort();
	} else {
		token.onCancellationRequested(() => controller.abort());
	}
	return controller.signal;
}

/** The prefix lookups of a composition whose accounts all publish under their own key, unless `owners` says otherwise. */
export function prefixesOf(adapters: readonly AgentAdapter[], directory?: ProviderDirectory, owners?: () => PrefixOwner[]): Pick<HeadlessComposition, 'prefixOwners' | 'prefixOf' | 'reservedBases'> {
	const prefixOwners = owners ?? ((): PrefixOwner[] => [
		...adapters.map((adapter): PrefixOwner => ({ key: adapter.id, kind: 'agent', group: adapter.id, base: adapter.id, name: '', displayName: adapter.displayName, prefix: adapter.id, aliases: [] })),
		...(directory?.list() ?? []).map((provider): PrefixOwner => ({ key: provider.id, kind: 'provider', group: provider.record.type, base: provider.adapter.idPrefix, name: provider.record.label, displayName: provider.displayName, prefix: provider.prefix, aliases: provider.aliases })),
	]);
	return {
		prefixOwners,
		prefixOf: key => prefixOwners().find(owner => owner.key === key)?.prefix ?? key,
		reservedBases: () => new Set([...adapters.map(adapter => adapter.id), ...(directory?.adapterList() ?? []).map(adapter => adapter.idPrefix)]),
	};
}

/** One agent the server serves, and what it launches. */
export interface HarnessAgent {
	readonly adapter: AgentAdapter;
	readonly native?: boolean;
	/** The launch context the host resolves; `undefined` says the agent is not installed. */
	readonly launch?: () => Promise<LaunchContext | undefined>;
	/** Whether runs may use the agent; true by default. */
	readonly enabled?: boolean;
}

/** The key-based providers a test serves beside its agents. */
export interface HarnessProviders {
	readonly records: ProviderRecord[];
	/** The API key of each provider, by provider id. */
	readonly keys?: Record<string, string>;
	readonly adapters: ProviderAdapter[];
	/** How long a model lookup may take; the catalog's own default otherwise. */
	readonly listTimeoutMs?: number;
}

export interface ServerOptions {
	readonly token?: string;
	readonly toolCallWaitMs?: number;
	readonly providers?: HarnessProviders;
	/** The clock and idle limit of the runs use case. */
	readonly runClock?: { readonly now: () => number; readonly idleMs: number };
	/** The saved models the runs use case lists. */
	readonly models?: ReadonlyArray<SubagentModel>;
	/** The hub tool groups an account has switched off; none by default. */
	readonly hubGroupsOff?: (accountKey: string) => readonly string[];
}

/** A server that is listening, with what the test needs to drive it. */
export interface RunningServer {
	readonly url: string;
	readonly host: HeadlessHost;
	/** The store root the server writes to, removed with the server. */
	readonly root: string;
	/** The runs use case over the same agents. */
	readonly runs: RunService;
	/** The folders clients reported over `PUT /v1/client/folders`. */
	readonly clientFolders: ClientFolders;
	/** The Agent Host Protocol host attached to the server. */
	readonly ahp: AhpHost;
	/** The WebSocket address of the Agent Host Protocol endpoint. */
	readonly ahpUrl: string;
	/** The HTTP server itself, for a test that closes it. */
	readonly server: http.Server;
	/** The chat service of each agent, by id. */
	readonly services: ReadonlyMap<string, ChatService>;
	/** How often runs took and gave back their hold on an agent process. */
	readonly holds: { taken: number; released: number };
	/** Records a context window as the engine does when a turn reports one. */
	reportWindow(agentId: string, model: string, size: number): void;
}

const cleanups: Array<() => Promise<void>> = [];

/**
 * Starts the server on a free port over the given agents, with a store root of
 * its own. The mock agent is served by default.
 */
export async function start(agents: HarnessAgent[] = [{ adapter: mockAdapter() }], options: ServerOptions = {}): Promise<RunningServer> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-server-'));
	const host = createHeadlessHost({ root, log: NO_LOG });
	const loopback = new McpBridge(NO_LOG);
	const windows = new Map<string, Map<string, number>>();
	const windowsOf = (agentId: string): Map<string, number> => {
		let reported = windows.get(agentId);
		if (!reported) {
			reported = new Map();
			windows.set(agentId, reported);
		}
		return reported;
	};
	const services = new Map<string, ChatService>();
	for (const { adapter, launch } of agents) {
		services.set(adapter.id, new ChatService({
			adapter,
			host,
			bridge: toolsOver(loopback),
			resolveLaunch: () => launch
				? launch()
				: Promise.resolve({ entryPath: MOCK_AGENT, installDir: '', storageDir: path.join(root, `agent-${adapter.id}`), workspaceFolder: root, settings: {} }),
			refineWindow: (model, size) => { windowsOf(adapter.id).set(model, size); },
		}));
	}
	let providers: ProviderRuntime | undefined;
	if (options.providers) {
		await host.writeSetting('providerAccounts', options.providers.records);
		for (const [id, key] of Object.entries(options.providers.keys ?? {})) {
			await host.secrets.set(id, key);
		}
		const directory = new ProviderDirectory({ settings: host.settings, secrets: host.secrets, adapters: options.providers.adapters, log: NO_LOG });
		providers = {
			directory,
			catalog: new ProviderCatalog({ directory, state: host.state, names: new ModelNames(host.state), created: MODEL_CREATED, log: NO_LOG, timeoutMs: options.providers.listTimeoutMs }),
			recordTurn: () => undefined,
		};
	}
	// The mock agent has no native profile, so a run drives the harness's own process through a RunAgent.
	const holds = { taken: 0, released: 0 };
	const runAgents = new Map<string, RunAgent>();
	const nativeClients: NativeClient[] = [];
	for (const { adapter, enabled, native } of agents) {
		const service = services.get(adapter.id)!;
		const nativeClient = native ? new NativeClient(adapter, { entryPath: MOCK_AGENT, installDir: '', storageDir: path.join(root, `native-${adapter.id}`), workspaceFolder: root, settings: {} }, { log: NO_LOG, storageDir: root, clientVersion: '' }) : undefined;
		if (nativeClient) {
			nativeClients.push(nativeClient);
		}
		runAgents.set(adapter.id, {
			adapter,
			enabled: enabled ?? true,
			get settings() { return service.adapterSettings; },
			client: () => nativeClient ? Promise.resolve(nativeClient) : service.client(),
			retain: () => {
				holds.taken++;
				let released = false;
				return () => {
					if (!released) {
						released = true;
						holds.released++;
					}
				};
			},
		});
	}
	const targets: RunTargetSource = {
		adapters: agents.map(agent => agent.adapter),
		prefixOwners: () => composition.prefixOwners(),
		agentOf: id => runAgents.get(id),
	};
	const runs = new RunService({
		resolve: (model, account) => resolveRunTarget(targets, model, account),
		bridge: toolsOver(loopback),
		store: new RunLogStore(path.join(root, 'runs')),
		log: NO_LOG,
		allTargets: () => runTargetsOf(targets),
		now: options.runClock?.now,
		idleMs: options.runClock?.idleMs,
		models: options.models && (() => options.models ?? []),
		hubGroupsOff: options.hubGroupsOff,
	});
	const clientFolders = new ClientFolders();
	let ahp: AhpHost | undefined;
	const composition: HeadlessComposition = {
		host,
		adapters: agents.map(agent => agent.adapter),
		...prefixesOf(agents.map(agent => agent.adapter), providers?.directory),
		providers,
		runs,
		clientFolders,
		serviceOf: id => services.get(id),
		reportedWindowsOf: agentId => windowsOf(agentId),
		close: async () => { await Promise.all([...services.values()].map(service => service.close())); },
	};
	const server = createServer({ composition, token: options.token, toolCallWaitMs: options.toolCallWaitMs, ahpStore: path.join(root, 'ahp'), onAhp: attached => { ahp = attached; } });
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
	const address = server.address() as AddressInfo;
	cleanups.push(async () => {
		const closed = new Promise<void>(resolve => server.close(() => resolve()));
		server.closeAllConnections();
		await closed;
		runs.dispose();
		for (const client of nativeClients) {
			client.dispose();
		}
		await composition.close();
		loopback.dispose();
		try {
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {
			// A mock agent still shutting down can hold the folder on Windows; it is left to the temp folder's own clean-up.
		}
	});
	return {
		url: `http://127.0.0.1:${address.port}`,
		host,
		root,
		runs,
		clientFolders,
		ahp: ahp as AhpHost,
		ahpUrl: `ws://127.0.0.1:${address.port}/ahp`,
		server,
		services,
		holds,
		reportWindow: (agentId, model, size) => { windowsOf(agentId).set(model, size); },
	};
}

/** Stops every server a test started and forgets it. */
export async function closeServers(): Promise<void> {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
}
