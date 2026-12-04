/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SERVER_MIGRATIONS } from '../../migrations/server';
import type { ServerMigrationContext } from '../../migrations/server/context';
import type { AgentAdapter, AgentSettings, LaunchContext } from '../core/adapter';
import { accountAdapter, accountDisplayName, accountEnvironment, accountsSupported, extraAccounts, isExtraAccount, isServing, namedAdapter, readAccounts, typeIdOf } from '../core/accounts';
import { ADAPTERS } from '../core/agents';
import type { PrefixOwner } from '../core/accountNames';
import { signIn } from '../core/auth';
import { startCliLogin, type CliLogin } from '../core/cliLogin';
import { findInstalled } from '../core/installers';
import { runMigrations, type Migration, type MigrationReport } from '../core/migrations';
import { killStrayAgents } from '../core/processes';
import { readAgentSettings } from '../core/settings';
import { modelsStateKey, type ModelEntry } from '../core/modelInfo';
import { ClientFolders } from '../core/clientFolders';
import { RunService } from '../engine/agentRuns/RunService';
import { RunLogStore } from '../engine/agentRuns/runLog';
import { AgentHostTools } from '../engine/agentRuns/agentHostTools';
import { NativeAgents } from '../engine/agentRuns/nativeAgents';
import { resolveRunTarget, runTargetsOf, type RunTargetSource } from '../engine/agentRuns/targets';
import { usageToolGroup } from '../engine/agentRuns/usageToolGroup';
import { ChatService } from '../engine/chat/ChatService';
import { PlanUsage, type PlanUsageAccount } from '../engine/usage/planUsage';
import { readHandoffOptions } from '../engine/agentRuns/handoffOptions';
import { readTranscriptOptions, type TranscriptOptions } from '../engine/chat/messages';
import type { ToolBridge } from '../engine/chat/types';
import { UsageStore } from '../engine/chat/usage';
import { DEFAULT_RETAIN_DAYS, UsageLedger } from '../engine/usage/ledger';
import type { UsageHistorySurface } from '../ui/messages';
import { ModelNames } from '../engine/models/modelNames';
import { ProviderCatalog } from '../engine/providers/catalog';
import { ProviderDirectory } from '../engine/providers/directory';
import { ProviderControl } from '../engine/providers/control';
import type { ProviderRuntime } from '../engine/providers/runtime';
import { MODEL_CREATED } from '../hosts/http/server';
import { createUsageHistorySurface } from '../hosts/http/usageSurface';
import type { ChatRequest } from '../engine/model/chat';
import { ControlService, type ControlSurface } from '../engine/control/ControlService';
import { withScope } from '../core/logging';
import type { HostPort, Log } from '../engine/ports/host';
import { accountFolder, accountsRoot, agentsRoot } from '../engine/store/paths';
import { defaultWorkspaceOf } from '../hosts/http/config';
import { createHeadlessHost, openStoreFiles, stderrLog, type HeadlessHost } from '../hosts/http/host';

/**
 * Runs the server migrations over the files under the store root. The server
 * awaits this before it builds the composition, so no agent starts, and nothing
 * reads an account, until the files are in their current shape.
 */
export function migrateServerFiles(options: {
	readonly root: string;
	readonly log?: Log;
	readonly adapters?: readonly AgentAdapter[];
	readonly platform?: NodeJS.Platform;
	readonly migrations?: readonly Migration<ServerMigrationContext>[];
}): Promise<MigrationReport> {
	const log = options.log ?? stderrLog;
	const { root, config, state } = openStoreFiles({ root: options.root, log });
	return runMigrations<ServerMigrationContext>({
		scope: 'server',
		migrations: options.migrations ?? SERVER_MIGRATIONS,
		context: {
			root,
			config,
			state,
			log,
			agentTypes: (options.adapters ?? ADAPTERS).filter(adapter => !isExtraAccount(adapter)).map(typeIdOf),
			env: process.env,
			homedir: os.homedir(),
			platform: options.platform ?? process.platform,
			stopLeftovers: killStrayAgents,
		},
		state,
		lockDir: root,
		log,
	});
}

/** What the headless gateway needs to exist. */
export interface HeadlessCompositionOptions {
	/** The store root: `config.json`, `state.json`, `secrets.json` and `agents/<id>` live here. */
	readonly root: string;
	/**
	 * The loopback MCP bridge the request's tools reach the HTTP client through.
	 * The engine's `McpBridge` is host-neutral, so a headless host passes one of
	 * those; the server may supply its own.
	 */
	readonly bridge: ToolBridge;
	/** Where the host tells what it does; the server's stderr by default. */
	readonly log?: Log;
	/** Where the adapters' npm manifests are; the working directory by default. */
	readonly extensionDir?: string;
	/** The client whose chats these are: the token's principal, or `default` when there is none. */
	readonly owner?: string;
	/** The agents this gateway serves: the registry by default, and the one under test in a test. */
	readonly adapters?: readonly AgentAdapter[];
	/** The platform the extra accounts are checked against; this process's by default. */
	readonly platform?: NodeJS.Platform;
	/** Whether the agents' apps are scanned once the hub has started; on by default. */
	readonly scanAppsAtStart?: boolean;
}

/** One host, the adapters it can drive, and the chat use case of each. */
export interface HeadlessComposition {
	readonly host: HostPort;
	readonly adapters: readonly AgentAdapter[];
	/** The service of one agent, by the id the registry gives it. */
	serviceOf(agentId: string): ChatService | undefined;
	/** The context windows an agent reported for its models, which the model list serves; a host that tracks none omits it. */
	reportedWindowsOf?(agentId: string): ReadonlyMap<string, number>;
	/** The usage history the page charts; a composition without one simply offers no Usage view. */
	readonly usageHistory?: UsageHistorySurface;
	/** Every account and provider with the prefix its models publish under, whether or not it serves right now. Read live: accounts change while the server runs. */
	prefixOwners(): PrefixOwner[];
	/** The prefix the models of the account with this key publish under; the key itself when no account has it. */
	prefixOf(key: string): string;
	/** The names an account's prefix may not take: the agent type ids and the providers' id prefixes. */
	reservedBases(): ReadonlySet<string>;
	/** The key-based providers and their models; a composition without one serves agents alone. */
	readonly providers?: ProviderRuntime;
	/** The agent runs use case; a composition without one serves no `/v1/runs` route. */
	readonly runs?: RunService;
	/** The folders the connected clients say they have open; a composition without it serves no `/v1/client/folders` route. */
	readonly clientFolders?: ClientFolders;
	/** Stops every agent and releases the sessions of every chat. */
	close(): Promise<void>;
}

/** The headless gateway's composition, with the control page's operations over the same agents and store. */
export interface HeadlessGateways extends HeadlessComposition {
	/** The host the gateway runs in, which also writes the settings the control page changes. */
	readonly host: HeadlessHost;
	/** The agent processes of the AHP runs, apart from the chat services'. */
	readonly nativeAgents: NativeAgents;
	/** What the user switched off for each account's AHP agent, and the apps found. */
	readonly agentHostTools: AgentHostTools;
	readonly control: ControlSurface;
	/** The dashboard's operations on the key-based providers. */
	readonly providerControl: ProviderControl;
	/** The plan limits of every account, read from what is already known. */
	readonly planUsage: PlanUsage;
	/** The cache and usage figures the page shows, as the chat services record them. */
	readonly usage: UsageStore;
	/** The token usage of finished turns, kept day by day. */
	readonly ledger: UsageLedger;
	/** The usage history the page charts. */
	readonly usageHistory: UsageHistorySurface;
	/** The transcript settings the services read, from the host's `config.json`. */
	transcriptOptions(): TranscriptOptions;
	/** The context windows an agent reported for its models, which the model list serves. */
	reportedWindowsOf(agentId: string): ReadonlyMap<string, number>;
	/** Serves one more account: builds its chat service and adds it to {@link adapters}. */
	addAccountAdapter(adapter: AgentAdapter): void;
	/** Stops serving an account: closes its chat service and drops it from {@link adapters}. */
	removeAccountAdapter(accountId: string): Promise<void>;
}

/** Writes the request as a JSON file in `folder` when the agent's `dumpRequests` setting is on; a failure is logged, never thrown. */
export function dumpRequest(folder: string, request: ChatRequest, settings: AgentSettings | undefined, log: Log): void {
	if (settings?.dumpRequests !== true) {
		return;
	}
	try {
		fs.mkdirSync(folder, { recursive: true });
		const file = path.join(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}-${request.chatId.replace(/[^\w-]/g, '_').slice(0, 40)}.json`);
		fs.writeFileSync(file, JSON.stringify(request, undefined, 2), 'utf8');
		log(`Request written to ${file}`, 'debug');
	} catch (error) {
		log(`Could not write the request dump: ${error instanceof Error ? error.message : String(error)}`, 'warn');
	}
}

/** The engine wired for a process with no window: the same agents and chats the extension serves. */
export function createHeadlessComposition(options: HeadlessCompositionOptions): HeadlessGateways {
	const root = path.resolve(options.root);
	const log = options.log ?? stderrLog;
	const extensionDir = options.extensionDir ?? process.cwd();
	const platform = options.platform ?? process.platform;
	// The caller migrates the store first (see `migrateStore`), so every read below sees the current shape.
	const host = createHeadlessHost({ root, log, owner: options.owner });
	// One array, changed in place, so everything holding it sees accounts come and go.
	const bases = options.adapters ?? ADAPTERS;
	const adapters: AgentAdapter[] = bases.map(base => namedAdapter(base, () => readAccounts(host.settings, typeIdOf(base)).find(record => record.id === base.id)));
	/** Writes started while the gateway is built; closing waits for them, so none lands in a folder being removed. */
	const startup: Promise<void>[] = [];
	for (const base of bases) {
		const warn = (message: string): void => withScope(log, base.id)(message, 'warn');
		const extras = extraAccounts(readAccounts(host.settings, base.id, warn), base.id);
		if (accountsSupported(base, platform)) {
			adapters.push(...extras.map(record => accountAdapter(base, record.id, () => readAccounts(host.settings, base.id).find(stored => stored.id === record.id))));
		} else if (!isExtraAccount(base) && extras.length > 0) {
			warn('Extra accounts are only available on Windows; the stored accounts are ignored.');
		}
	}
	const agentsDir = agentsRoot(root);
	/** Where the agents are installed, and where an install reports what it does. */
	const install = {
		storageDir: agentsDir,
		extensionDir,
		log,
		progress: (message: string) => log(message),
	};
	const usage = new UsageStore(log);
	/** The token usage of finished turns, which the page charts; recorded in memory and flushed a couple of seconds later. */
	const ledger = new UsageLedger({
		root,
		retainDays: host.settings.get<number>('usage.retentionDays') ?? DEFAULT_RETAIN_DAYS,
		log,
	});
	const directory = new ProviderDirectory({ settings: host.settings, secrets: host.secrets, log });
	const providers: ProviderRuntime = {
		directory,
		catalog: new ProviderCatalog({ directory, state: host.state, names: new ModelNames(host.state), created: MODEL_CREATED, log }),
		recordTurn: (providerId, turnUsage, workspace) => {
			ledger.record({ at: Date.now(), agent: providerId, workspace, usage: turnUsage });
			usage.recordTurn(providerId, turnUsage, false);
			providerControl.afterTurn(providerId);
		},
	};
	const providerControl = new ProviderControl({
		directory,
		catalog: providers.catalog,
		secrets: host.secrets,
		state: host.state,
		writeConfig: (key, value) => host.writeSetting(key, value),
		// Read on every call: accounts and providers are added while the server runs.
		owners: () => prefixOwners(),
		reservedBases: () => reservedBases(),
		log,
		usage,
	});
	const prefixOwners = (): PrefixOwner[] => [
		...bases.flatMap(base => readAccounts(host.settings, typeIdOf(base)).map((record): PrefixOwner => ({
			key: record.id,
			kind: 'agent',
			group: typeIdOf(base),
			base: typeIdOf(base),
			name: record.name,
			displayName: accountDisplayName(base.displayName, record.name),
			prefix: record.prefix,
			aliases: record.aliases,
		}))),
		...directory.list().map((provider): PrefixOwner => ({
			key: provider.id,
			kind: 'provider',
			group: provider.record.type,
			base: provider.adapter.idPrefix,
			name: provider.record.label,
			displayName: provider.displayName,
			prefix: provider.prefix,
			aliases: provider.aliases,
		})),
	];
	const reservedBases = (): ReadonlySet<string> => new Set([...bases.map(base => typeIdOf(base)), ...directory.adapterList().map(adapter => adapter.idPrefix)]);
	const usageHistory = createUsageHistorySurface({
		ledger,
		agents: () => [
			...adapters.map(adapter => ({ id: adapter.id, displayName: adapter.displayName })),
			...directory.list().map(provider => ({ id: provider.id, displayName: provider.displayName })),
		],
		writeRetention: days => host.writeSetting('usage.retentionDays', days),
	});
	/** The context windows each agent reported, which narrow the windows its models are served with. */
	const reportedWindows = new Map<string, Map<string, number>>();
	const windowsOf = (agentId: string): Map<string, number> => {
		let windows = reportedWindows.get(agentId);
		if (!windows) {
			windows = new Map();
			reportedWindows.set(agentId, windows);
		}
		return windows;
	};
	const transcriptOptions = (): TranscriptOptions => readTranscriptOptions(host.settings);
	const settingsOf = (adapter: AgentAdapter): AgentSettings => {
		const result = readAgentSettings(adapter, host.settings);
		for (const warning of result.warnings) {
			withScope(log, adapter.id)(warning, 'warn');
		}
		return result.values;
	};

	/** The folder of the window the extension would have; a request that names another folder is rooted in it instead. */
	const workspaceFolder = (): string => defaultWorkspaceOf(host.settings) ?? process.cwd();

	const resolveLaunch = async (adapter: AgentAdapter): Promise<LaunchContext | undefined> => {
		const settings = settingsOf(adapter);
		const installed = await findInstalled(adapter, {
			...install,
			settings,
		});
		if (!installed) {
			return undefined;
		}
		return {
			...installed,
			storageDir: accountFolder(root, adapter.id),
			settings,
			workspaceFolder: workspaceFolder(),
		};
	};

	// Read on every call: accounts and providers are added and removed while the server runs.
	const planUsage = new PlanUsage({
		log,
		accounts: () => prefixOwners().flatMap((owner): PlanUsageAccount[] => {
			if (owner.kind === 'agent') {
				const adapter = adapters.find(candidate => candidate.id === owner.key);
				if (!adapter || !isServing(adapter, host.settings)) {
					return [];
				}
				return [{
					id: owner.key,
					name: owner.displayName,
					kind: 'agent',
					state: () => control.usage(owner.key),
					canRefresh: () => !!adapter.usage && !adapter.usage.onDemandOnly && services.get(owner.key)?.isRunning === true,
					refresh: () => control.refreshUsage(owner.key, false),
				}];
			}
			if (!directory.isEnabled(owner.key)) {
				return [];
			}
			return [{
				id: owner.key,
				name: owner.displayName,
				kind: 'provider',
				state: () => providerControl.meters(owner.key),
				canRefresh: () => true,
				refresh: () => providerControl.refreshMeters(owner.key, false),
			}];
		}),
	});
	const services = new Map<string, ChatService>();
	const addService = (adapter: AgentAdapter): void => {
		// What the extension's provider hands its chat service, mirrored over this host:
		// the transcript settings, the cache and usage figures
		// the page shows, an expired sign-in and the request dump.
		services.set(adapter.id, new ChatService({
			adapter,
			host,
			bridge: options.bridge,
			resolveLaunch: () => resolveLaunch(adapter),
			isEnabled: () => isServing(adapter, host.settings),
			readUsage: only => planUsage.read(only),
			client: { onSignInUrl: prompt => control.reportSignInUrl(adapter.id, prompt) },
			transcriptOptions,
			dumpRequest: (request, settings) => dumpRequest(path.join(accountFolder(root, adapter.id), 'requests'), request, settings, withScope(log, adapter.id)),
			refineWindow: (model, size) => { windowsOf(adapter.id).set(model, size); },
			finished: turn => {
				usage.recordTurn(adapter.id, adapter.reportsCache === false ? undefined : turn.usage, turn.background);
				ledger.record({ at: Date.now(), agent: adapter.id, workspace: turn.chat?.workspace, usage: turn.usage });
				if (!turn.background && adapter.usage && !adapter.usage.onDemandOnly) {
					void control.refreshUsage(adapter.id, false).catch(error => {
						withScope(log, adapter.id)(`Could not read the usage: ${error instanceof Error ? error.message : String(error)}`, 'warn');
					});
				}
			},
			measured: measurement => usage.recordRequest(adapter.id, measurement),
			signInRequired: () => {
				// The page draws the sign-in state from the store, so it is redrawn once the store says signed out.
				void host.state.update(`signedIn.${adapter.id}`, false)
					.then(() => control.refresh(adapter.id))
					.catch(error => {
						withScope(log, adapter.id)(`Could not record the expired sign-in: ${error instanceof Error ? error.message : String(error)}`, 'warn');
					});
			},
			agentChanged: change => {
				if (change === 'restarted') {
					// A restarted agent may be another account or version; the windows it reported are no longer known.
					reportedWindows.delete(adapter.id);
				}
			},
		}));
	};
	for (const adapter of adapters) {
		addService(adapter);
	}

	const addAccountAdapter = (adapter: AgentAdapter): void => {
		if (services.has(adapter.id)) {
			return;
		}
		addService(adapter);
		adapters.push(adapter);
	};
	const removeAccountAdapter = async (accountId: string): Promise<void> => {
		const index = adapters.findIndex(adapter => adapter.id === accountId);
		const service = services.get(accountId);
		if (index >= 0) {
			adapters.splice(index, 1);
		}
		services.delete(accountId);
		reportedWindows.delete(accountId);
		await service?.close();
		await nativeAgents.forget(accountId);
	};

	/** The login programs waiting for a pasted code, by agent. */
	const logins = new Map<string, CliLogin>();

	// The same operations the sidebar drives, over this host's store, agents and
	// settings, so the browser page installs, signs in and configures as the
	// extension does.
	const control = new ControlService({
		adapters,
		state: host.state,
		secrets: host.secrets,
		settings: host.settings,
		usage,
		install,
		accountsDir: accountsRoot(root),
		platform,
		owners: prefixOwners,
		reservedBases,
		agentHostTools: () => agentHostTools,
		writeConfig: async (key, value) => {
			await host.writeSetting(key, value);
			// A setting decides how the agents launch, so the launch read is forgotten.
			for (const service of services.values()) {
				service.invalidateLaunch();
			}
		},
		host: {
			submitSignInCode: (agentId, code) => logins.get(agentId)?.submitCode(code) ?? false,
			signIn: async agentId => {
				const adapter = adapters.find(item => item.id === agentId);
				const service = services.get(agentId);
				const launch = adapter ? await resolveLaunch(adapter) : undefined;
				if (!adapter || !service || !launch) {
					return { ok: false, message: 'Install the agent first.' };
				}
				// A browser flow runs inside the agent: the page shows the URL it asks for and this waits for the result.
				const browser = adapter.auth.find(method => method.kind === 'oauth-browser' && !method.terminalCommand);
				if (browser) {
					return signIn(adapter, { kind: 'browser', method: browser }, {
						ctx: launch,
						runTerminal: async () => { },
						startAgent: methodId => service.startForSignIn(methodId),
					});
				}
				const terminal = adapter.auth.find(method => method.kind === 'oauth-browser' && method.terminalCommand);
				if (terminal?.kind === 'oauth-browser' && terminal.terminalCommand) {
					const accountEnv = accountEnvironment(adapter, launch.storageDir);
					// A server has no terminal to open, so it runs the login program itself: the page shows the
					// address the program prints and hands back the code that address ends in.
					logins.get(adapter.id)?.cancel();
					const startedAt = Date.now();
					const login = startCliLogin({
						command: process.execPath,
						args: [launch.entryPath, ...terminal.terminalCommand],
						env: { ELECTRON_RUN_AS_NODE: '1', ...adapter.backgroundLoginEnv, ...accountEnv },
						completed: adapter.signInCompleted ? () => adapter.signInCompleted!(startedAt, accountEnv) : undefined,
					});
					const url = await login.url;
					if (url) {
						logins.set(adapter.id, login);
						control.reportSignInUrl(adapter.id, { url, message: 'Open this page, sign in, then paste the code it shows below.', codeEntry: true });
						try {
							const result = await login.done;
							if (result.ok) {
								await service.restart();
								await nativeAgents.restart(adapter.id);
							}
							return result;
						} finally {
							if (logins.get(adapter.id) === login) {
								logins.delete(adapter.id);
							}
							control.reportSignInUrl(adapter.id, undefined);
						}
					}
					login.cancel();
					// The program could not start or printed no address, so the page hands over the command to run by hand.
					let command = ['node', `"${launch.entryPath}"`, ...terminal.terminalCommand].join(' ');
					let where = 'one';
					if (Object.keys(accountEnv).length > 0) {
						// The account keeps its own sign-in in a folder the variables name, so the command sets them first.
						command = Object.entries(accountEnv)
							.map(([name, value]) => `$env:${name}='${value.replace(/'/g, "''")}'; `)
							.join('') + command;
						where = 'a PowerShell terminal (it is a PowerShell command)';
					}
					return { ok: false, message: `This server could not run the sign-in itself. Run this in ${where}, then choose Refresh usage: ${command}` };
				}
				return { ok: false, message: `${adapter.displayName} has no sign-in this server can run.` };
			},
			launchOf: adapter => resolveLaunch(adapter),
			confirmUninstall: async () => true,
			closeSessions: async agentId => { await services.get(agentId)?.closeAllSessions(); },
			restartAgent: async agentId => {
				await services.get(agentId)?.restart();
				await nativeAgents.restart(agentId);
			},
			refreshAgent: agentId => { services.get(agentId)?.invalidateLaunch(); },
			prepareAgent: async agentId => {
				const service = services.get(agentId);
				if (!service) {
					return false;
				}
				try {
					await service.client();
					return true;
				} catch {
					return false;
				}
			},
			askAgent: (agentId, prompt) => services.get(agentId)?.askAgent(prompt) ?? Promise.resolve(undefined),
			accountAdded: adapter => addAccountAdapter(adapter),
			accountRemoved: accountId => removeAccountAdapter(accountId),
			cancelSignIn: async agentId => {
				logins.get(agentId)?.cancel();
				// A browser sign-in waits inside the agent; a restart ends the wait.
				await services.get(agentId)?.restart();
				await nativeAgents.restart(agentId);
			},
		},
	});

	// Agents sign in with their account only; a key an earlier version saved for one is dropped.
	startup.push((async () => {
		for (const adapter of [...adapters]) {
			if (await host.secrets.get(adapter.id) !== undefined) {
				await host.secrets.delete(adapter.id);
				log(`Removed the API key saved for ${adapter.displayName}; agents now sign in with their account only.`);
			}
		}
	})().catch(error => log(`Could not remove the saved agent API keys: ${error instanceof Error ? error.message : String(error)}`, 'warn')));

	// The AHP path reads no agent setting: each agent runs on its CLI's defaults.
	const resolveAhpLaunch = async (adapter: AgentAdapter): Promise<LaunchContext | undefined> => {
		const launch = await resolveLaunch(adapter);
		return launch && { ...launch, settings: {} };
	};

	// The AHP runs have processes of their own; the account-wrapped adapter is the one the chat service uses.
	const nativeAgents = new NativeAgents({
		adapterOf: id => services.get(id)?.adapter,
		isEnabled: adapter => isServing(adapter, host.settings),
		resolveLaunch: resolveAhpLaunch,
		toolConfigOf: id => agentHostTools.toolConfigOf(id),
		log,
	});
	const targets: RunTargetSource = { adapters, prefixOwners, agentOf: agentId => nativeAgents.agentOf(agentId) };
	const runs = new RunService({
		resolve: (model, account) => resolveRunTarget(targets, model, account),
		bridge: options.bridge,
		store: new RunLogStore(path.join(root, 'runs')),
		log,
		allTargets: () => runTargetsOf(targets),
		handoffOptions: () => readHandoffOptions(key => host.settings.get(key)),
		hubGroupsOff: key => agentHostTools.hubGroupsOff(key),
		// The saved model lists: a run's tool description reads them without starting an agent.
		models: () => prefixOwners().flatMap(owner => {
			const saved = owner.kind === 'agent' && nativeAgents.agentOf(owner.key)?.enabled ? host.state.get<unknown>(modelsStateKey(owner.key)) : undefined;
			return Array.isArray(saved) ? saved.flatMap((entry: Partial<ModelEntry>) => typeof entry?.value === 'string' && typeof entry.info?.name === 'string' ? [{
				id: `${owner.prefix}/${entry.value}`, agent: owner.key, name: entry.info.name,
				...(typeof entry.info.maxInputTokens === 'number' ? { maxInputTokens: entry.info.maxInputTokens } : {}),
				...(typeof entry.info.maxOutputTokens === 'number' ? { maxOutputTokens: entry.info.maxOutputTokens } : {}),
				...(typeof entry.info.imageInput === 'boolean' ? { imageInput: entry.info.imageInput } : {}),
				...(Array.isArray(entry.info.efforts) ? { efforts: entry.info.efforts } : {}),
				...(typeof entry.info.defaultEffort === 'string' ? { defaultEffort: entry.info.defaultEffort } : {}),
			}] : []) : [];
		}),
	});

	runs.hubGroups.register(usageToolGroup(only => planUsage.read(only)));

	const agentHostTools: AgentHostTools = new AgentHostTools({
		accounts: () => {
			const owners = prefixOwners().filter(owner => owner.kind === 'agent');
			return owners.flatMap(owner => {
				if (!nativeAgents.agentOf(owner.key)?.enabled) {
					return [];
				}
				const typeName = bases.find(base => typeIdOf(base) === owner.base)?.displayName ?? owner.displayName;
				const title = owners.filter(other => other.base === owner.base).length > 1 ? owner.displayName : typeName;
				return [{ id: owner.key, typeId: owner.base, title }];
			});
		},
		state: host.state,
		launchOf: async accountId => {
			const adapter = services.get(accountId)?.adapter;
			return adapter ? resolveAhpLaunch(adapter) : undefined;
		},
		accountEnvOf: (accountId, ctx) => {
			const adapter = services.get(accountId)?.adapter;
			return adapter ? accountEnvironment(adapter, ctx.storageDir) : {};
		},
		restart: accountId => nativeAgents.restart(accountId),
		whenIdle: accountId => runs.whenAgentIdle(accountId),
		isBusy: accountId => runs.isAgentBusy(accountId),
		hubGroups: () => runs.hubGroups.list(),
		onHubGroupsChange: listener => runs.hubGroups.onDidChange(listener),
		log,
	});
	// The app scan runs once the startup work is done, and never holds it up.
	// An account whose agent isn't installed has no launch context, so its scan starts no process.
	if (options.scanAppsAtStart !== false) {
		void Promise.allSettled(startup)
			.then(() => agentHostTools.scan())
			.catch(error => log(`Could not scan the agent apps: ${error instanceof Error ? error.message : String(error)}`, 'warn'));
	}

	return {
		host,
		adapters,
		providers,
		runs,
		nativeAgents,
		agentHostTools,
		clientFolders: new ClientFolders(),
		serviceOf: agentId => services.get(agentId),
		prefixOwners,
		prefixOf: key => prefixOwners().find(owner => owner.key === key)?.prefix ?? key,
		reservedBases,
		addAccountAdapter,
		removeAccountAdapter,
		control,
		providerControl,
		planUsage,
		usage,
		ledger,
		usageHistory,
		transcriptOptions,
		reportedWindowsOf: agentId => windowsOf(agentId),
		close: async () => {
			await Promise.all(startup);
			agentHostTools.dispose();
			runs.dispose();
			await nativeAgents.dispose();
			await Promise.all([...services.values()].map(service => service.close()));
			// The turns of the last couple of seconds are still in memory; they reach the folder before the process goes.
			await ledger.close();
		},
	};
}
