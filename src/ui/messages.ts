/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { UsageWindow } from '../core/adapter';

export type SettingValue = string | number | boolean | string[];

export interface SettingView {
	key: string;
	label: string;
	description: string;
	type: 'string' | 'number' | 'boolean' | 'enum' | 'string-list';
	value: SettingValue;
	options?: string[];
	optionDescriptions?: string[];
	/** Set when each account of the agent keeps its own value. */
	perAccount?: boolean;
}

export type InstallView = 'installed' | 'not-installed' | 'installing';
export type SignedInView = 'yes' | 'no' | 'unknown';
export type UsageStatusView = 'unsupported' | 'idle' | 'loading' | 'ok' | 'unavailable' | 'error';

export interface UsageView {
	status: UsageStatusView;
	windows: UsageWindow[];
	note?: string;
	error?: string;
	fetchedAt?: number;
	/** Cache misses of chats that were already running. */
	cacheMisses?: { unexpected: number; expired: number; lostTokens: number; expiredLostTokens: number };
}

export interface AgentCardState {
	id: string;
	displayName: string;
	install: InstallView;
	/** Whether the extension installed the agent and so can uninstall it. */
	removable: boolean;
	signedIn: SignedInView;
	/** Why the account has to sign in again; shown while it is signed out. */
	signInNotice?: string;
	enabled: boolean;
	visible: boolean;
	settings: SettingView[];
	usage: UsageView;
	/** Text for the operation in progress, such as "Signing in..." */
	busy?: string;
	/** Percent of the install done, when it is known. */
	installPercent?: number;
	/** A page the user has to open to finish signing in, with the agent's instructions for it. */
	signInUrl?: { url: string; message: string; codeEntry?: boolean };
	error?: string;
	/** The picker group id of this entry. */
	vendor: string;
	/** Set on an extra account's entry: the id of its agent type. */
	accountOf?: string;
	/** The name of an added account, `''` for the default one; on a type entry, the name of its own sign-in's account once added. */
	accountName?: string;
	/** What the models of an added account start with, such as `claude-work`. */
	prefix?: string;
	/** Earlier prefixes that still reach an added account. */
	aliases?: string[];
	/** Whether the entry is an account that was added; a type entry without one draws no row. */
	added: boolean;
	/** Set only on a type entry: the card switch of every account of the type. */
	accountsEnabled?: boolean;
	/** Set only on a type entry: whether the type can take one more account here. */
	canAddAccount?: boolean;
	/** Set only on a type entry while an account of it is being added, or after that failed. */
	adding?: AddingAccountView;
	/** A few model values of the agent, for the example ids of Add account. */
	exampleModels?: string[];
}

/** An account being added, as the card shows it. */
export interface AddingAccountView {
	name: string;
	/** The id the account gets, which also names its sign-in page. */
	accountId: string;
	step: 'signIn' | 'usage' | 'failed';
	message?: string;
	signInUrl?: { url: string; message: string; codeEntry?: boolean };
}

/** One key-based provider as the page draws it. The key itself never travels; `hasKey` says one is saved. */
export interface ProviderCardState {
	id: string;
	type: string;
	typeName: string;
	label: string;
	/** What the models of the account start with. */
	prefix: string;
	/** Earlier prefixes that still reach the account. */
	aliases: string[];
	/** The type name, with ` · <label>` for a named account. */
	displayName: string;
	/** The picker group id of this provider; the same as `displayName`. */
	vendor: string;
	enabled: boolean;
	baseUrl: string;
	defaultBaseUrl: string;
	/** The extra headers the user saved. */
	headers: Record<string, string>;
	hasKey: boolean;
	keyStatus: 'ok' | 'rejected' | 'unchecked' | 'checking';
	modelCount: number;
	usage: UsageView;
	/** Text for the operation in progress. */
	busy?: string;
	error?: string;
}

/** A provider type the page can add, as the server describes it. */
export interface ProviderTypeView {
	type: string;
	idPrefix?: string;
	displayName: string;
	defaultBaseUrl: string;
	keyPrefix?: string;
	keyHelpUrl?: string;
	/** A few model values of the type, for the example ids of Add account. */
	exampleModels?: string[];
	/** Set while an account of the type is being added, or after that failed. */
	adding?: { name: string; step: 'key' | 'usage' | 'failed'; message?: string };
}

/** The names the Models page edits: each agent's provider and its models, with the name the agent itself gives them. */
export interface ModelsView {
	agents: Array<{
		agentId: string;
		provider: { name: string; default: string };
		models: Array<{ value: string; name: string; default: string }>;
	}>;
}

/** What the Models page asks of the host; each action resolves to the notice the page shows. */
export interface ModelsSurface {
	view(): Promise<ModelsView>;
	setProviderName(agentId: string, name: string): Promise<string>;
	setModelName(agentId: string, model: string, name: string): Promise<string>;
	/** Reads the agents' models again, and answers what it refreshed. */
	refresh(): Promise<string>;
}

/**
 * One point of the usage chart: a day, a week or an hour, and the four token kinds
 * that point spent. `w` and `a` index the workspaces and agents of the view, and
 * `v` is positional, so a month of history stays small on the wire.
 */
export interface UsagePoint {
	/** `YYYY-MM-DD` for a day or the week's Monday, `HH` for an hour. */
	d: string;
	w: number;
	a: number;
	/** Fresh input, cache read, cache write, output. */
	v: [number, number, number, number];
}

/** The usage history the page draws, in the three grids its ranges need. */
export interface UsageHistoryView {
	retentionDays: number;
	agents: Array<{ id: string; name: string }>;
	workspaces: Array<{ id: string; name: string }>;
	/** At most 30 days of daily points. */
	days: UsagePoint[];
	/** The whole retention window, one point per week. */
	weeks: UsagePoint[];
	/** At most 24 hours of today. */
	today: UsagePoint[];
	/** True when nothing has ever been recorded. */
	empty: boolean;
}

/** What the Usage view asks of the host. Range and filters stay on the page; only retention travels. */
export interface UsageHistorySurface {
	view(): Promise<UsageHistoryView>;
	setRetentionDays(days: number): Promise<void>;
	/** Told when the history moved, so the page can draw it again; returns a function that unsubscribes. */
	onDidChange(listener: () => void): () => void;
}

/** The server the page runs from, as the header and the Server settings view show it. */
export interface ServerView {
	/** The port the server listens on now. */
	port: number;
	/** The port saved for the next start; it differs from `port` until the server restarts. */
	savedPort: number;
	/** The control page's address with the token, for the header link. */
	url: string;
	/** `ACP_HUB_PORT` names the port, so the saved one is ignored. */
	portFromEnv: boolean;
	/** Whether the server answers; the sidebar sets it to false when its link to the server drops. */
	alive: boolean;
}

/** What the server tells the page about itself, and lets it change. */
export interface ServerSurface {
	view(): ServerView;
	/** Saves the port for the next start. */
	setPort(port: number): Promise<void>;
	/** Stops the server, ending every session; a window starts it again on the saved port. */
	restart(): void;
}

/** One account's agent tools, as the Agent host view draws them. */
export interface ToolPanelView {
	accountId: string;
	title: string;
	/** The tools the agent has, where that is known. */
	total?: number;
	/** When the account's apps were last found, in epoch milliseconds. */
	foundAt?: number;
	/** Whether the agent can look for apps of its account. */
	scans: boolean;
	scanning: boolean;
	scanError?: string;
	groups: Array<{ id: string; label: string; names: string[]; state: 'required' | 'switchable' | 'readOnly'; on: boolean }>;
	apps?: { label: string; items: Array<{ id: string; name: string; tools: number; on: boolean; isNew: boolean }> };
	offCount: number;
}

export interface AgentHostToolsView {
	panels: ToolPanelView[];
}

/** Everything the page draws, in one snapshot that names no host. */
export interface ControlState {
	agents: AgentCardState[];
	globalSettings?: SettingView[];
	/** Present when the host can describe its server. */
	server?: ServerView;
	/** Present when the host can rename providers and models. */
	models?: ModelsView;
	/** Present when the host runs agents through the agent host and can switch their tools. */
	agentHost?: AgentHostToolsView;
	/** Present when the host keeps a history of what the turns spent. */
	usage?: UsageHistoryView;
	/** Present when the host has key-based providers. */
	providers?: ProviderCardState[];
	providerTypes?: ProviderTypeView[];
	/** What the last Add provider did, when it has something to say. */
	providerNotice?: string;
	/** What the last Models action did. */
	notice?: string;
	/** Whether the models are being read from the agents now. */
	refreshing?: boolean;
	/**
	 * Why the host cannot reach its server, when it cannot. The page says so and
	 * offers to start one; a host that is the server leaves it out.
	 */
	linkError?: string;
	/** Whether the host is starting the server the page asked for. */
	starting?: boolean;
}

export type ToWebview = { type: 'state' } & ControlState;

export type FromWebview =
	| { type: 'ready' }
	| { type: 'setGlobalSetting'; key: string; value: SettingValue }
	| { type: 'install' | 'uninstall' | 'signIn' | 'refreshUsage' | 'copySignInUrl' | 'openSignInUrl'; agentId: string }
	| { type: 'addAgent' | 'removeAgent'; agentId: string }
	| { type: 'submitSignInCode'; agentId: string; code: string }
	| { type: 'setEnabled'; agentId: string; enabled: boolean }
	/** `agentId` is the type id. */
	| { type: 'addAccount'; agentId: string; name: string }
	/** `agentId` is the type id. */
	| { type: 'cancelAddAccount'; agentId: string }
	| { type: 'removeAccount'; agentId: string }
	/** `agentId` is the account's key. */
	| { type: 'renameAccount'; agentId: string; name: string }
	| { type: 'removeAccountAlias'; agentId: string; alias: string }
	| { type: 'setAccountsEnabled'; agentId: string; enabled: boolean }
	| { type: 'setSetting'; agentId: string; key: string; value: SettingValue }
	| { type: 'setProviderName'; agentId: string; name: string }
	| { type: 'setModelName'; agentId: string; model: string; name: string }
	| { type: 'refreshModels' }
	| { type: 'addProvider'; providerType: string; label: string; key: string }
	/** Forgets the failure the last add of the type left. */
	| { type: 'dismissProviderAdd'; providerType: string }
	| { type: 'removeProvider' | 'refreshProviderModels' | 'refreshProviderUsage'; providerId: string }
	| { type: 'renameProvider'; providerId: string; label: string }
	| { type: 'removeProviderAlias'; providerId: string; alias: string }
	| { type: 'setProviderEnabled'; providerId: string; enabled: boolean }
	| { type: 'replaceProviderKey'; providerId: string; key: string }
	/** An empty `baseUrl` restores the default. */
	| { type: 'setProviderBaseUrl'; providerId: string; baseUrl: string }
	| { type: 'setProviderHeaders'; providerId: string; headers: Record<string, string> }
	/** Opening the Agent host view; the apps found so far count as seen. */
	| { type: 'showAgentHost' }
	| { type: 'setToolGroup'; accountId: string; groupId: string; on: boolean }
	| { type: 'setToolApp'; accountId: string; appId: string; on: boolean }
	| { type: 'rescanApps'; accountId: string }
	| { type: 'setRetentionDays'; days: number }
	| { type: 'setServerPort'; port: number }
	| { type: 'restartServer' }
	/** Only a window can answer this: it starts the server its sidebar is not reaching. */
	| { type: 'startServer' };

/** Everything the page asks a host to do; the same message travels over either transport. */
export type ControlAction = FromWebview;
