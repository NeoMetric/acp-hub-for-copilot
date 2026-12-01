/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { VSCODE_MIGRATIONS } from '../migrations/vscode';
import { runMigrations } from './core/migrations';
import { scopedLog, type Log } from './core/logging';
import { resolveNode } from './core/nodeRuntime';
import { REGISTRY } from './core/registry';
import { loadConfig } from './hosts/http/config';
import { runStoreMigrations } from './hosts/http/host';
import { openSharedStore } from './core/sharedStore';
import { stateStoreOf } from './core/stateStore';
import { recordStoragePath } from './core/storageCleanup';
import { vendorOf } from './core/vendors';
import { agentsRoot, storageRoot } from './engine/store/paths';
import { ModelNames } from './engine/models/modelNames';
import { copilotProvidersFile, syncAccountVendors } from './hosts/vscode/applyNames';
import { syncModels } from './hosts/vscode/syncModels';
import { PromptFiles } from './hosts/vscode/promptFiles';
import { replaceSystemPromptOf } from './hosts/vscode/promptSections';
import { ServerLink, type ServerEndpoint } from './hosts/vscode/serverLink';
import { providerBodyOf } from './hosts/vscode/requestMapping';
import { ServerProvider, type ServerProviderDeps } from './hosts/vscode/serverProvider';
import { warmAgents } from './hosts/vscode/warmAgents';
import { accountDisplayName, accountVendor, extraAccounts, readAccounts } from './core/accounts';
import { settingKey } from './core/settings';
import { storedProviders } from './hosts/vscode/storedProviders';
import { changedAgents, offeredIn, providerOffered } from './sidebar/agentChanges';
import { SidebarHost } from './sidebar/host';
import { SidebarRelay } from './sidebar/relay';
import type { ControlState } from './ui/messages';

/** How long a server no window uses stays up, in minutes, when the setting is absent. */
const DEFAULT_IDLE_MINUTES = 30;

/** The link this window owns, so `deactivate` stops the server this window started. */
let link: ServerLink | undefined;

/** What a build that adds its own surface to the window needs from this one. */
export interface HostServices {
	/** The server's endpoint, starting the server when this window may. */
	endpoint(): Promise<ServerEndpoint>;
	/** Calls `listener` with the endpoint whenever the server becomes ready, and with `undefined` when it goes away; returns the unsubscribe. */
	onDidChangeEndpoint(listener: (endpoint: ServerEndpoint | undefined) => void): () => void;
	readonly promptFiles: PromptFiles;
	readonly log: Log;
}

let services: HostServices | undefined;

/** The window's services once `activate` has built them; `undefined` before. */
export function hostServices(): HostServices | undefined {
	return services;
}

/**
 * The window as a client of the ACP Hub server: it reaches or starts the
 * server, publishes the models of every agent through a provider of its own,
 * and hands the sidebar the server's control surface. The agents, their
 * settings and their sign-in live in the server; nothing here knows which
 * agent is which beyond the registry's ids and display names.
 */
/** What an entry that builds on this activation asks of it. */
export interface ActivateOptions {
	/** Model vendors of the entry's own that the manifest rewrite at start must keep. */
	readonly keptVendors?: readonly string[];
}

export async function activate(context: vscode.ExtensionContext, options: ActivateOptions = {}): Promise<void> {
	const output = vscode.window.createOutputChannel('ACP Hub', { log: true });
	const log = scopedLog(output);
	// The server's own lines live in a channel of their own, so the window's channel shows only what the window did.
	const serverOutput = vscode.window.createOutputChannel('ACP Hub Server', { log: true });
	const serverLog = scopedLog(serverOutput);
	const root = storageRoot();
	const extensionDir = context.extensionUri.fsPath;
	const globalStorageDir = context.globalStorageUri.fsPath;
	// The install root of both gateways: an agent installed here is installed for the server, with its logs and pid registry.
	const agentsDir = agentsRoot(root);
	const settings = vscode.workspace.getConfiguration('acpHub');
	const config = loadConfig(root, log);

	// One store for both gateways, so a chat saved in VS Code resumes in the server, and back.
	const shared = openSharedStore({ root, fallbackRoot: globalStorageDir, log });
	log(`The shared store is in ${shared.root}.`, 'debug');
	// The scopes run in order, each awaited, before the first read of the accounts or the providers below.
	const vscodeMigrated = await runMigrations({
		scope: 'vscode',
		migrations: VSCODE_MIGRATIONS,
		context: {
			config,
			state: shared.store.state,
			log,
			globalStorageDir,
			agentsRoot: agentsDir,
			agentIds: REGISTRY.agents.map(agent => agent.id),
			legacyState: stateStoreOf(context.globalState),
			// What the user saved in their own settings; the previous version read the agents' settings from there.
			savedSetting: section => settings.inspect(section)?.globalValue,
			agentSettingKeys: Object.fromEntries(REGISTRY.agents.map(agent => [agent.id, [...REGISTRY.commonSettings, ...agent.settings].map(spec => spec.key)])),
			copilotProvidersFile: copilotProvidersFile(),
		},
		state: shared.store.state,
		lockDir: shared.root,
		log,
	});
	if (vscodeMigrated.failed) {
		log(`The extension's storage was not fully migrated; continuing with what was done. ${vscodeMigrated.failed.id} failed (${messageOf(vscodeMigrated.failed.error)}); it will be retried on the next start.`, 'warn');
	}
	const migrated = await runStoreMigrations({ root: shared.root, config, state: shared.store.state, log });
	if (migrated.failed) {
		log(`The store was not fully migrated; continuing with what was done. ${migrated.failed.id} failed (${messageOf(migrated.failed.error)}); it will be retried on the next start.`, 'warn');
	}
	// The uninstall hook deletes the agents with the extension.
	recordStoragePath(extensionDir, agentsDir);

	const providers = new Map<string, ServerProvider>();

	// The instruction and prompt files Copilot would offer a chat, which the prompt points the agent to.
	const promptFiles = new PromptFiles({
		home: os.homedir(),
		// The active profile's prompts folder, which sits beside the extension's global storage.
		profilePromptsDir: path.join(path.dirname(path.dirname(globalStorageDir)), 'prompts'),
		windowFolders: () => vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [],
		trusted: () => vscode.workspace.isTrusted,
		locations: () => {
			const chat = vscode.workspace.getConfiguration('chat');
			return { instructions: chat.get<Record<string, boolean>>('instructionsFilesLocations'), prompt: chat.get<Record<string, boolean>>('promptFilesLocations') };
		},
	});

	const binding = new ServerLink({
		root,
		detached: settings.get<boolean>('server.detached') ?? true,
		autoStart: settings.get<boolean>('server.autoStart') ?? true,
		idleMinutes: Math.max(0, settings.get<number>('server.idleTimeoutMinutes') ?? DEFAULT_IDLE_MINUTES),
		version: typeof context.extension.packageJSON?.version === 'string' ? context.extension.packageJSON.version : undefined,
		serverScript: path.join(extensionDir, 'dist', 'server.js'),
		nodeCommand: () => resolveNode({ root, log }),
		extensionDir,
		log,
		serverLog,
	});
	link = binding;
	services = {
		endpoint: async () => {
			const state = await binding.ensure();
			if (state.kind !== 'ready') {
				throw new Error(state.reason);
			}
			return state.endpoint;
		},
		onDidChangeEndpoint: listener => binding.onDidChange(state => listener(state.kind === 'ready' ? state.endpoint : undefined)),
		promptFiles,
		log,
	};
	// A server that cannot be used is named once per change, in the channel the user opens for it.
	binding.onDidChange(state => {
		if (state.kind === 'ready') {
			log(`The ACP Hub server answers on ${state.endpoint.baseUrl}${state.owned ? ' (this window started it)' : ''}.`, 'debug');
			warmAgents(state.endpoint).then(
				agents => log(`Starting the ${agents.join(', ') || 'no'} agent(s) ahead of the first chat.`),
				error => log(`Could not warm the agents: ${messageOf(error)}`, 'warn'),
			);
		} else {
			log(state.reason, 'warn');
		}
	});

	// The last state the sidebar drew; a provider offers nothing for an entry that state switched off or dropped.
	let drawn: ControlState | undefined;

	// One registration per vendor, whichever agent id holds it; a rename moves an agent id to another vendor.
	interface Registered {
		agentId: string;
		displayName: string;
		provider: ServerProvider;
		registration: vscode.Disposable;
	}
	const registrations = new Map<string, Registered>();
	// Groups the manifest keeps without a registration: a provider that is switched off, or one the workbench refused.
	const heldGroups = new Map<string, string>();

	const release = (vendor: string): void => {
		const entry = registrations.get(vendor);
		if (!entry) {
			return;
		}
		registrations.delete(vendor);
		entry.registration.dispose();
		entry.provider.dispose();
		if (providers.get(entry.agentId) === entry.provider) {
			providers.delete(entry.agentId);
		}
	};

	const registerProvider = (agentId: string, vendor: string, displayName: string, body?: ServerProviderDeps['body']): void => {
		const current = registrations.get(vendor);
		if (current?.agentId === agentId) {
			current.displayName = displayName;
			return;
		}
		// The workbench allows one registration per vendor, so the old holder of the vendor and the old vendor of the agent go first.
		release(vendor);
		for (const [other, entry] of [...registrations]) {
			if (entry.agentId === agentId) {
				release(other);
			}
		}
		const provider = new ServerProvider({
			agentId,
			vendor,
			link: binding,
			// Read-only: the server's saved models, so the window offers them before the server answers.
			state: shared.store.state,
			log: scopedLog(output, agentId),
			// A chat whose folders this machine does not have runs in the agents folder, as it always did.
			windowFolder: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? agentsDir,
			prompt: { replace: id => replaceSystemPromptOf(config, id), files: folders => promptFiles.get(folders) },
			isOffered: () => drawn ? offeredIn(drawn, agentId) : undefined,
			...(body ? { body } : {}),
		});
		let registration: vscode.Disposable;
		try {
			registration = vscode.lm.registerLanguageModelChatProvider(vendor, provider);
		} catch (error) {
			provider.dispose();
			throw error;
		}
		registrations.set(vendor, { agentId, displayName, provider, registration });
		providers.set(agentId, provider);
		// The Agents window only lists what the workbench resolved, so the models are asked for once.
		void provider.publishModels();
	};
	context.subscriptions.push({ dispose: () => { for (const vendor of [...registrations.keys()]) { release(vendor); } } });

	/** A registration the workbench refuses is logged and its group kept in the manifest; it is not thrown. */
	const tryRegister = (agentId: string, vendor: string, displayName: string, body?: ServerProviderDeps['body']): void => {
		try {
			registerProvider(agentId, vendor, displayName, body);
		} catch (error) {
			heldGroups.set(vendor, displayName);
			log(`Could not register the model provider ${agentId}: ${messageOf(error)}`, 'warn');
		}
	};

	// Before the server answers, each agent type registers as its stored sign-in record says; a type with no record keeps its own group.
	for (const agent of REGISTRY.agents) {
		const records = readAccounts(config, agent.id, message => log(message, 'warn'));
		const own = records.find(record => record.id === agent.id);
		registerProvider(agent.id, accountVendor(vendorOf(agent.id), own?.name ?? ''), accountDisplayName(agent.displayName, own?.name ?? ''));
		if (process.platform === 'win32') {
			for (const record of extraAccounts(records, agent.id)) {
				tryRegister(record.id, accountVendor(vendorOf(agent.id), record.name), accountDisplayName(agent.displayName, record.name));
			}
		}
	}

	// Seeded from config.json like the accounts, so a window that starts before the server answers keeps their groups in the manifest.
	for (const { id, vendor } of storedProviders(config)) {
		if (config.get<boolean>(settingKey(id, 'enabled')) === false) {
			heldGroups.set(vendor, vendor);
		} else {
			tryRegister(id, vendor, vendor, providerBodyOf);
		}
	}
	// The manifest names the picker groups, so an installed extension lists one per account; a development host never writes its own source.
	const manifestFile = path.join(extensionDir, 'package.json');
	const baseVendors = new Set([...REGISTRY.agents.map(agent => vendorOf(agent.id)), ...(options.keptVendors ?? [])]);
	// VS Code knows only the groups of the manifest it loaded, and the Copilot CLI takes its models from one window,
	// so a window that loaded without a group asks for its own reload even when another window wrote the group.
	const loadedVendors = new Set(loadedVendorsOf(context.extension.packageJSON));
	let promptedMissing = '';
	const syncManifest = (): void => {
		if (context.extensionMode !== vscode.ExtensionMode.Production) {
			return;
		}
		try {
			const vendors = [
				...[...registrations].filter(([vendor]) => !baseVendors.has(vendor)).map(([vendor, entry]) => ({ vendor, displayName: entry.displayName })),
				...[...heldGroups].filter(([vendor]) => !baseVendors.has(vendor) && !registrations.has(vendor)).map(([vendor, displayName]) => ({ vendor, displayName })),
			];
			const changed = syncAccountVendors({ packageJson: manifestFile, vendors, baseVendors });
			const missing = vendors.map(entry => entry.vendor).filter(vendor => !loadedVendors.has(vendor)).sort().join('\n');
			if (changed || (missing !== '' && missing !== promptedMissing)) {
				promptedMissing = missing;
				void vscode.window.showInformationMessage('Reload the window to update the account groups in the model picker.', 'Reload Window').then(answer => {
					if (answer === 'Reload Window') {
						return vscode.commands.executeCommand('workbench.action.reloadWindow');
					}
					return undefined;
				});
			}
		} catch (error) {
			log(`Could not update the account groups in ${manifestFile}: ${messageOf(error)}`, 'warn');
		}
	};
	syncManifest();

	const relay = new SidebarRelay({
		link: binding,
		openExternal: async url => { await vscode.env.openExternal(vscode.Uri.parse(url)); },
		copyToClipboard: async text => { await vscode.env.clipboard.writeText(text); },
		confirmUninstall: async displayName => {
			const confirmed = await vscode.window.showWarningMessage(
				`Uninstall ${displayName}?`,
				{ modal: true, detail: 'This deletes the agent and the data the extension keeps for it. Your sign-in, saved API key and settings are kept.' },
				'Uninstall',
			);
			return confirmed === 'Uninstall';
		},
		log,
	});
	const sidebar = new SidebarHost(relay, {
		assetUri: relative => vscode.Uri.joinPath(context.extensionUri, relative),
		theme: () => {
			const kind = vscode.window.activeColorTheme.kind;
			return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
		},
		onThemeChange: listener => vscode.window.onDidChangeActiveColorTheme(() => listener()),
	});

	// An agent that was installed, uninstalled, switched on or off, signed in or given a key changes
	// which models the picker may offer, so that agent's provider is asked to list them again.
	const unsubscribeCards = relay.onState(state => {
		// A server that is away says nothing about accounts or offered agents: keep the groups and saved lists.
		if (state.linkError !== undefined || state.agents.length === 0) {
			return;
		}
		// The server's entries are the truth about which agent id serves which group: a gone or moved group is released, a new one registered.
		const wanted = new Map<string, { agentId: string; displayName: string; body?: ServerProviderDeps['body'] }>();
		heldGroups.clear();
		for (const entry of state.agents.filter(agent => agent.added)) {
			wanted.set(entry.vendor, { agentId: entry.id, displayName: entry.displayName });
		}
		for (const entry of state.providers ?? []) {
			// The group stays in the manifest whatever the switch says, so turning a provider off asks for no reload.
			if (providerOffered(entry)) {
				wanted.set(entry.vendor, { agentId: entry.id, displayName: entry.displayName, body: providerBodyOf });
			} else {
				heldGroups.set(entry.vendor, entry.displayName);
			}
		}
		for (const [vendor, entry] of [...registrations]) {
			if (wanted.get(vendor)?.agentId !== entry.agentId) {
				release(vendor);
			}
		}
		for (const [vendor, entry] of wanted) {
			tryRegister(entry.agentId, vendor, entry.displayName, entry.body);
		}
		syncManifest();
		for (const agentId of changedAgents(drawn, state)) {
			providers.get(agentId)?.refresh();
		}
		drawn = state;
	});

	context.subscriptions.push(
		output,
		serverOutput,
		binding,
		relay,
		{ dispose: unsubscribeCards },
		vscode.window.registerWebviewViewProvider('acpHub.agents', sidebar),
		vscode.commands.registerCommand('acpHub.showLogs', () => output.show()),
		vscode.commands.registerCommand('acpHub.showServerLogs', () => serverOutput.show()),
		vscode.commands.registerCommand('acpHub.stopServer', async () => {
			if (await binding.stopServer()) {
				void vscode.window.showInformationMessage('The ACP Hub server and its agents were stopped. They start again when a chat needs them.');
			} else {
				void vscode.window.showWarningMessage('The ACP Hub server could not be stopped. See the ACP Hub log for the reason.');
			}
		}),
		vscode.commands.registerCommand('acpHub.signIn', async () => {
			const picked = await vscode.window.showQuickPick(
				REGISTRY.agents.map(agent => ({ label: agent.displayName, id: agent.id })),
				{ title: 'Sign in to an agent' },
			);
			if (picked) {
				relay.send({ type: 'signIn', agentId: picked.id });
			}
		}),
		vscode.commands.registerCommand('acpHub.install', () => vscode.commands.executeCommand('acpHub.agents.focus')),
		vscode.commands.registerCommand('acpHub.refreshUsage', () => {
			for (const agent of REGISTRY.agents) {
				relay.send({ type: 'refreshUsage', agentId: agent.id });
			}
		}),
		vscode.commands.registerCommand('acpHub.syncModels', async () => {
			const state = await binding.ensure({ background: true });
			if (state.kind !== 'ready') {
				void vscode.window.showWarningMessage(`The ACP Hub server is not available (${state.reason}), so the model pickers were not synced.`);
				return;
			}
			try {
				const outcome = await syncModels({
					endpoint: state.endpoint,
					agents: [...registrations].map(([vendor, entry]) => ({ id: entry.agentId, displayName: entry.displayName, vendor })),
					names: new ModelNames(shared.store.state),
					state: shared.store.state,
					packageJson: path.join(extensionDir, 'package.json'),
					providersFile: copilotProvidersFile(),
				});
				for (const problem of outcome.problems) {
					log(problem, 'warn');
				}
				for (const provider of providers.values()) {
					provider.refresh();
				}
				const summary = `Synced ${outcome.models} model(s) of ${outcome.providers} agent(s) into the Copilot model pickers.`;
				const advice = outcome.reloadNeeded
					? 'Reload the window to see the provider names, and restart the Copilot CLI.'
					: 'Restart the Copilot CLI to see them there.';
				// Each target reported its own outcome, so a failure in one still says what the other did.
				const text = [summary, advice, ...outcome.problems].join(' ');
				const reload = 'Reload Window';
				const choices = outcome.reloadNeeded ? [reload] : [];
				const answer = outcome.problems.length > 0
					? await vscode.window.showWarningMessage(text, ...choices)
					: await vscode.window.showInformationMessage(text, ...choices);
				if (answer === reload) {
					await vscode.commands.executeCommand('workbench.action.reloadWindow');
				}
			} catch (error) {
				void vscode.window.showErrorMessage(`The model pickers were not synced: ${messageOf(error)}`);
			}
		}),
	);

	// The server runs whether or not a chat is open, so the sidebar has a state to draw at once. This is a
	// background start: a window that opens after the user stopped the server attaches to one that answers,
	// but starts none, so opening a window does not undo the stop.
	void binding.ensure({ background: true });
}

export async function deactivate(): Promise<void> {
	const owned = link;
	link = undefined;
	await owned?.dispose();
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The picker groups of the manifest VS Code loaded for this window. */
function loadedVendorsOf(packageJSON: unknown): string[] {
	const entries = (packageJSON as { contributes?: { languageModelChatProviders?: Array<{ vendor?: unknown }> } } | undefined)?.contributes?.languageModelChatProviders;
	return Array.isArray(entries) ? entries.flatMap(entry => typeof entry?.vendor === 'string' ? [entry.vendor] : []) : [];
}
