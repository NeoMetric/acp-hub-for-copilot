/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ACCOUNTS_ENABLED_KEY, PER_ACCOUNT_SETTINGS, accountAdapter, accountsKey, accountsSupported, isExtraAccount, readAccounts, typeIdOf, type AccountRecord } from '../../core/accounts';
import { aliasesAfterRename, newAccountKey, nameProblem, prefixFor, type PrefixOwner } from '../../core/accountNames';
import type { AgentAdapter, AgentSettings, LaunchContext } from '../../core/adapter';
import { ModelNames } from '../models/modelNames';
import { getInstallAction, getInstallState, installAgent, uninstallAgent, type AgentInstallAction, type InstallEnvironment, type InstallState } from '../../core/installers';
import type { ProviderRecord } from '../../core/providerRecords';
import { readAgentSettings, settingKey } from '../../core/settings';
import type { UsageState, UsageStore } from '../chat/usage';
import type { ConfigReader, SecretStore, StateStore } from '../ports/state';

/** A value a setting holds; the same kinds the agent adapters declare. */
export type SettingValue = string | number | boolean | string[];

/** What the host's configuration can be written with: a setting, an account list, or `undefined` to remove the key. */
export type ConfigValue = SettingValue | AccountRecord[] | ProviderRecord[] | Record<string, string> | undefined;

/** What signing an agent in produced. */
export interface SignInOutcome {
	ok: boolean;
	message?: string;
}

/** Where an install reports how far it got; the fraction is absent while it is unknown. */
export type InstallProgress = (message: string, fraction?: number) => void;

/**
 * What the service asks of the host it runs in: the parts that need the host's
 * own window, its own agents, or the way it launches them. Everything else — the
 * store, the settings, the installs, the usage — the service does itself, which
 * is what lets a second host drive the same page.
 */
export interface ControlHost {
	/** Signs the agent in through the host's own flow: its prompts, its terminal or its browser. */
	signIn(agentId: string): Promise<SignInOutcome>;
	/** Controls an agent whose CLI has one shared sign-in on this machine. */
	readonly sharedSignIn?: {
		readonly agentId: string;
		readEmail(entryPath: string): Promise<string | undefined>;
		signOut(entryPath: string): Promise<void>;
		cancelSignIn(): boolean;
		isSigningIn(): boolean;
	};
	/** Hands the code the user pasted to the sign-in that waits for one; false when none does. */
	submitSignInCode?(agentId: string, code: string): boolean;
	/** Shows the host's own output; a host that keeps none for the page leaves it out. */
	showOutput?(): void;
	/** What launching the agent takes, or `undefined` when it is not installed. */
	launchOf(adapter: AgentAdapter): Promise<LaunchContext | undefined>;
	/** Asks the user to confirm an uninstall; a host whose page already asked answers true. */
	confirmUninstall?(adapter: AgentAdapter): Promise<boolean>;
	/** Stops the chats the agent is running, so its files can be replaced. */
	closeSessions?(agentId: string): Promise<void>;
	/** Restarts the agent, so it runs the files and the credentials that are there now. */
	restartAgent?(agentId: string): Promise<void>;
	/** Reloads the agent's models after an install or a setting change. */
	refreshAgent?(agentId: string): void;
	/** Republishes the agent's model list, where the host has one to publish. */
	publishModels?(agentId: string): Promise<void>;
	/** Starts the agent so its usage can be read; resolves `false` when it cannot start. */
	prepareAgent?(agentId: string): Promise<boolean>;
	/** Sends a prompt to the running agent, for a usage source that reads the account that way. */
	askAgent?(agentId: string, prompt: string): Promise<string | undefined>;
	/** An account was added: the host builds its chat service and lists the adapter. */
	accountAdded?(adapter: AgentAdapter): void;
	/** An account was removed: the host closes its chat service and drops the adapter. */
	accountRemoved?(accountId: string): Promise<void>;
	/** Gives up on a sign-in that is still waiting, so its `signIn` call settles. */
	cancelSignIn?(agentId: string): Promise<void>;
}

/** How far adding an account got; it is shown on the card of the type until it ends. */
export interface AddAccountProgress {
	/** The id the account gets once it is added. */
	readonly accountId: string;
	readonly name: string;
	/** `signIn` waits for the user, `usage` reads the account, `failed` ended without adding it. */
	readonly step: 'signIn' | 'usage' | 'failed';
	/** Why it failed. */
	readonly message?: string;
}

/** The state key of the text shown while the account is signed out. */
export function signInNoticeKey(agentId: string): string {
	return `accounts.signInNotice.${agentId}`;
}

/** Every operation the page performs, as one surface both hosts can offer. */
export interface ControlSurface {
	agents(): readonly AgentAdapter[];
	visibleAgents(): string[] | undefined;
	saveVisibleAgents(agentIds: string[]): Promise<void>;
	installState(agentId: string): Promise<InstallState>;
	/** The pinned runtime operation available now; status checks never install or stop agents. */
	installAction(agentId: string): Promise<AgentInstallAction | undefined>;
	/** Rejects when the install fails. */
	install(agentId: string, onProgress: InstallProgress): Promise<void>;
	/** Resolves to false when the user declines to uninstall. */
	uninstall(agentId: string): Promise<boolean>;
	isSignedIn(agentId: string): Promise<boolean | undefined>;
	/** Why the account has to sign in again, when something stored a reason; cleared once it signs in. */
	signInNotice(agentId: string): string | undefined;
	signIn(agentId: string): Promise<SignInOutcome>;
	sharedSignIn?(agentId: string): { email?: string; signingIn: boolean } | undefined;
	switchAccount?(agentId: string): Promise<SignInOutcome>;
	cancelSharedSignIn?(agentId: string): boolean;
	/** Passes the code the user pasted to the sign-in that waits for one; false when none does. */
	submitSignInCode(agentId: string, code: string): boolean;
	readSettings(agentId: string): AgentSettings;
	writeSetting(agentId: string, key: string, value: SettingValue): Promise<void>;
	/** Reads a setting under `acpHub.` that applies to every agent, such as `resume.transcriptDetail`. */
	readGlobalSetting(key: string): SettingValue | undefined;
	writeGlobalSetting(key: string, value: SettingValue): Promise<void>;
	isEnabled(agentId: string): boolean;
	setEnabled(agentId: string, enabled: boolean): Promise<void>;
	/** Whether the agent can run as extra accounts here. */
	supportsAccounts(typeId: string): boolean;
	/** The accounts stored for the agent type, the primary one included. */
	accounts(typeId: string): AccountRecord[];
	/** Whether the agent's account was added, so the agent serves. */
	isAdded(agentId: string): boolean;
	/** Whether the type can take one more account here. */
	canAddAccount(typeId: string): boolean;
	/**
	 * Adds an account: signs it in, reads its usage, and only then stores it. Rejects with
	 * the reason when it ends without an account; nothing of it is left behind then.
	 */
	addAccount(typeId: string, name: string): Promise<void>;
	/** Renames an added account; its old prefix stays as an alias, and sessions keep running. Rejects with the reason a name cannot be used. */
	renameAccount(key: string, name: string): Promise<void>;
	/** Forgets one old prefix of an added account. An unknown prefix changes nothing. */
	removeAccountAlias(key: string, alias: string): Promise<void>;
	/** Stops adding an account of the type, or forgets the failure the last attempt left. */
	cancelAddAccount(typeId: string): Promise<void>;
	/** How far adding an account of the type got, while it runs or after it failed. */
	addProgress(typeId: string): AddAccountProgress | undefined;
	removeAccount(accountId: string): Promise<void>;
	/** The card switch for every extra account of the type (default on). */
	accountsEnabled(typeId: string): boolean;
	setAccountsEnabled(typeId: string, enabled: boolean): Promise<void>;
	usage(agentId: string): UsageState;
	refreshUsage(agentId: string, force?: boolean): Promise<void>;
	/**
	 * Tells the page to draw an agent again after a change it could not observe
	 * itself, such as a sign-in that expired mid-turn.
	 */
	refresh(agentId: string): void;
	onUsageChange(listener: (agentId: string) => void): { dispose(): void };
	/** Tells a listener the page an agent asks the user to open to sign in; `undefined` clears it. */
	onSignInUrl?(listener: (agentId: string, prompt: SignInUrlPrompt | undefined) => void): { dispose(): void };
}

export interface SignInUrlPrompt {
	url: string;
	message: string;
	/** The page ends in a code the user pastes back, so the card offers a field for it. */
	codeEntry?: boolean;
}

/** What the service reads and writes, and what it asks the host to do. */
export interface ControlServiceOptions {
	/** The agents this host can drive. */
	readonly adapters: readonly AgentAdapter[];
	/** The store both gateways share. */
	readonly state: StateStore;
	/** The credentials both gateways share. */
	readonly secrets: SecretStore;
	/** The host's configuration, where the settings live. */
	readonly settings: ConfigReader;
	readonly usage: UsageStore;
	/** Where the agents are installed, and where the installs report what they do. */
	readonly install: InstallEnvironment;
	/** The folder holding one data folder per account. */
	readonly accountsDir: string;
	/** Writes one setting of the host's configuration; `key` is the name without the `acpHub.` prefix. */
	writeConfig(key: string, value: ConfigValue): Promise<void>;
	readonly host: ControlHost;
	/** Every account and provider with the prefixes it holds, serving or not. Read on each call. */
	owners(): readonly PrefixOwner[];
	/** Prefixes no account may take: the agent type ids and the provider type prefixes. */
	reservedBases(): ReadonlySet<string>;
	/** The platform the extra accounts are checked against; this process's by default. */
	readonly platform?: NodeJS.Platform;
}

/**
 * The page's operations, with no host in them: a sidebar in a window and a page
 * in a browser drive the same installs, settings, credentials and usage.
 */
export class ControlService implements ControlSurface {
	private switchingAccount = false;
	private sharedSignInEmail: string | undefined;
	private sharedSignInCheckedAt = 0;
	private sharedSignInRead: Promise<void> | undefined;
	private readonly signInUrlListeners = new Set<(agentId: string, prompt: SignInUrlPrompt | undefined) => void>();
	/** What the page draws from: a usage read, and a change of an agent the host learns of on its own. */
	private readonly changeListeners = new Set<(agentId: string) => void>();
	/** The account each type is adding now, or the failure its last attempt left; by type id. */
	private readonly adding = new Map<string, AddAccountProgress & { cancelled?: boolean }>();

	constructor(private readonly options: ControlServiceOptions) {
		// A usage read is the best proof of the account: limits came back, or the agent asked for credentials.
		options.usage.onDidChange(agentId => {
			const signedIn = options.usage.get(agentId).signedIn;
			if (signedIn !== undefined && options.state.get<boolean>(`signedIn.${agentId}`) !== signedIn) {
				void options.state.update(`signedIn.${agentId}`, signedIn);
			}
			if (signedIn === true && options.state.get(signInNoticeKey(agentId)) !== undefined) {
				void options.state.update(signInNoticeKey(agentId), undefined);
			}
			this.changed(agentId);
		});
	}

	agents(): readonly AgentAdapter[] {
		return this.options.adapters;
	}

	visibleAgents(): string[] | undefined {
		return this.options.state.get<string[]>('sidebar.visibleAgents');
	}

	async saveVisibleAgents(agentIds: string[]): Promise<void> {
		await this.options.state.update('sidebar.visibleAgents', agentIds);
	}

	async installState(agentId: string): Promise<InstallState> {
		const adapter = this.adapter(agentId);
		return getInstallState(adapter, this.installEnvironment(adapter));
	}

	async installAction(agentId: string): Promise<AgentInstallAction | undefined> {
		const adapter = this.adapter(agentId);
		return getInstallAction(adapter, this.installEnvironment(adapter));
	}

	async install(agentId: string, onProgress: InstallProgress): Promise<void> {
		const adapter = this.adapter(agentId);
		if (isExtraAccount(adapter)) {
			throw new Error('Install or update the agent type, not an individual account.');
		}
		if (adapter.install.kind === 'existing-cli' || adapter.findCommandOverride?.(this.readSettings(agentId))) {
			throw new Error(`${adapter.displayName} is managed externally; update its configured command yourself.`);
		}
		await installAgent(adapter, this.options.install, update => {
			if (update.state === 'progress') { onProgress(update.message, update.fraction); }
		});
		onProgress('Starting the agent...');
		for (const account of this.options.adapters.filter(item => typeIdOf(item) === typeIdOf(adapter))) {
			this.options.host.refreshAgent?.(account.id);
		}
		await this.options.host.publishModels?.(agentId);
	}

	async uninstall(agentId: string): Promise<boolean> {
		const adapter = this.adapter(agentId);
		if (isExtraAccount(adapter)) {
			throw new Error(`${adapter.displayName} is an account; remove the account instead of uninstalling.`);
		}
		if (this.options.host.confirmUninstall && !await this.options.host.confirmUninstall(adapter)) {
			return false;
		}
		await this.options.host.closeSessions?.(agentId);
		await this.options.host.restartAgent?.(agentId);
		await uninstallAgent(adapter, this.options.install);
		this.options.host.refreshAgent?.(agentId);
		await this.options.host.publishModels?.(agentId);
		return true;
	}

	async isSignedIn(agentId: string): Promise<boolean | undefined> {
		return this.options.state.get<boolean>(`signedIn.${agentId}`);
	}

	signInNotice(agentId: string): string | undefined {
		return this.options.state.get<string>(signInNoticeKey(agentId));
	}

	async signIn(agentId: string): Promise<SignInOutcome> {
		if (this.switchingAccount && this.options.host.sharedSignIn?.agentId === agentId) {
			return { ok: false, message: 'An account switch is already in progress.' };
		}
		const outcome = await this.signInAgent(agentId);
		if (outcome.ok) {
			void this.refreshUsage(agentId);
		}
		return outcome;
	}

	private async signInAgent(agentId: string): Promise<SignInOutcome> {
		const outcome = await this.options.host.signIn(agentId);
		if (outcome.ok) {
			await this.options.state.update(`signedIn.${agentId}`, true);
			await this.options.state.update(signInNoticeKey(agentId), undefined);
			if (this.options.host.sharedSignIn?.agentId === agentId) {
				this.sharedSignInCheckedAt = 0;
			}
		}
		return outcome;
	}

	sharedSignIn(agentId: string): { email?: string; signingIn: boolean } | undefined {
		const shared = this.options.host.sharedSignIn;
		if (shared?.agentId !== agentId) {
			return undefined;
		}
		const signingIn = shared.isSigningIn();
		if (!signingIn && !this.switchingAccount && !this.sharedSignInRead && Date.now() - this.sharedSignInCheckedAt >= 60_000) {
			this.sharedSignInRead = this.options.host.launchOf(this.adapter(agentId))
				.then(async launch => {
					this.sharedSignInEmail = launch ? await shared.readEmail(launch.entryPath) : undefined;
				})
				.catch(error => {
					this.sharedSignInEmail = undefined;
					this.options.install.log(`Could not read the signed-in account for ${agentId}: ${error instanceof Error ? error.message : String(error)}`, 'warn');
				})
				.finally(() => {
					this.sharedSignInCheckedAt = Date.now();
					this.sharedSignInRead = undefined;
					this.changed(agentId);
				});
		}
		return { email: this.sharedSignInEmail, signingIn };
	}

	cancelSharedSignIn(agentId: string): boolean {
		const shared = this.options.host.sharedSignIn;
		return shared?.agentId === agentId && shared.cancelSignIn();
	}

	async switchAccount(agentId: string): Promise<SignInOutcome> {
		const shared = this.options.host.sharedSignIn;
		if (shared?.agentId !== agentId) {
			return { ok: false, message: 'This agent does not offer account switching.' };
		}
		if (this.switchingAccount || shared.isSigningIn()) {
			return { ok: false, message: 'An account switch is already in progress.' };
		}
		this.switchingAccount = true;
		let signedIn = false;
		try {
			const launch = await this.options.host.launchOf(this.adapter(agentId));
			if (!launch) {
				return { ok: false, message: 'Install the agent first.' };
			}
			await this.sharedSignInRead;
			await this.options.usage.waitForReading(agentId);
			await this.options.host.restartAgent?.(agentId);
			await shared.signOut(launch.entryPath);
			this.sharedSignInEmail = undefined;
			this.sharedSignInCheckedAt = Date.now();
			await this.options.state.update(`signedIn.${agentId}`, false);
			this.options.usage.clearReading(agentId);
			const outcome = await this.signInAgent(agentId);
			signedIn = outcome.ok;
			if (signedIn) {
				await this.options.host.restartAgent?.(agentId);
			}
			return outcome;
		} finally {
			this.switchingAccount = false;
			if (signedIn) {
				void this.refreshUsage(agentId);
			}
			this.changed(agentId);
		}
	}

	submitSignInCode(agentId: string, code: string): boolean {
		return this.options.host.submitSignInCode?.(agentId, code) ?? false;
	}

	/** Passes on the page an agent asks the user to open to sign in. */
	reportSignInUrl(agentId: string, prompt: SignInUrlPrompt | undefined): void {
		for (const listener of [...this.signInUrlListeners]) {
			listener(agentId, prompt);
		}
	}

	onSignInUrl(listener: (agentId: string, prompt: SignInUrlPrompt | undefined) => void): { dispose(): void } {
		this.signInUrlListeners.add(listener);
		return { dispose: () => { this.signInUrlListeners.delete(listener); } };
	}

	readSettings(agentId: string): AgentSettings {
		const result = readAgentSettings(this.adapter(agentId), this.options.settings);
		for (const warning of result.warnings) { this.options.install.log(warning, 'warn'); }
		return result.values;
	}

	async writeSetting(agentId: string, key: string, value: SettingValue): Promise<void> {
		const owner = PER_ACCOUNT_SETTINGS.has(key) ? agentId : typeIdOf(this.adapter(agentId));
		await this.options.writeConfig(settingKey(owner, key), value);
	}

	readGlobalSetting(key: string): SettingValue | undefined {
		return this.options.settings.get<SettingValue>(key);
	}

	async writeGlobalSetting(key: string, value: SettingValue): Promise<void> {
		await this.options.writeConfig(key, value);
	}

	isEnabled(agentId: string): boolean {
		return this.options.settings.get<boolean>(settingKey(agentId, 'enabled')) ?? true;
	}

	async setEnabled(agentId: string, enabled: boolean): Promise<void> {
		await this.options.writeConfig(settingKey(agentId, 'enabled'), enabled);
		this.options.host.refreshAgent?.(agentId);
	}

	supportsAccounts(typeId: string): boolean {
		return accountsSupported(this.adapter(typeId), this.platform);
	}

	accounts(typeId: string): AccountRecord[] {
		return readAccounts(this.options.settings, typeId);
	}

	isAdded(agentId: string): boolean {
		const adapter = this.adapter(agentId);
		return this.accounts(typeIdOf(adapter)).some(record => record.id === adapter.id);
	}

	canAddAccount(typeId: string): boolean {
		const base = this.adapter(typeId);
		if (isExtraAccount(base)) {
			return false;
		}
		return !this.accounts(typeId).some(record => record.id === typeId) || accountsSupported(base, this.platform);
	}

	addProgress(typeId: string): AddAccountProgress | undefined {
		const progress = this.adding.get(typeId);
		return progress && { accountId: progress.accountId, name: progress.name, step: progress.step, ...(progress.message ? { message: progress.message } : {}) };
	}

	async addAccount(typeId: string, name: string): Promise<void> {
		const base = this.adapter(typeId);
		if (isExtraAccount(base)) {
			throw new Error(`${base.displayName} is an account; add accounts to its agent.`);
		}
		if (this.adding.get(typeId) && this.adding.get(typeId)!.step !== 'failed') {
			throw new Error(`An account of ${base.displayName} is being added already.`);
		}
		const existing = this.accounts(typeId);
		const primary = !existing.some(record => record.id === typeId);
		if (!primary && !accountsSupported(base, this.platform)) {
			throw new Error(`${base.displayName} cannot run as more than one account here.`);
		}
		const owners = this.options.owners();
		const problem = nameProblem({ owners, group: typeId, base: typeId, typeName: base.displayName, name, reserved: this.options.reservedBases() });
		if (problem) {
			throw new Error(problem);
		}
		if (await this.installState(typeId) !== 'installed') {
			throw new Error(`Install ${base.displayName} first.`);
		}
		const taken = new Set([...owners.map(owner => owner.key), ...this.options.adapters.map(item => item.id)]);
		const id = primary ? typeId : newAccountKey(typeId, taken);
		const record: AccountRecord = { id, name: name.trim(), prefix: prefixFor(typeId, name), aliases: [] };
		const progress: AddAccountProgress & { cancelled?: boolean } = { accountId: record.id, name: record.name, step: 'signIn' };
		this.adding.set(typeId, progress);
		this.changed(typeId);
		if (!primary) {
			this.options.host.accountAdded?.(accountAdapter(base, record.id, () => this.accounts(typeId).find(stored => stored.id === record.id) ?? record));
		}
		try {
			await this.signInAndRead(record.id, primary, progress);
		} catch (error) {
			if (!primary) {
				await this.forgetAccount(record.id, true).catch(cleanup => this.options.install.log(`Could not clean up the account ${record.id}: ${messageOf(cleanup)}`, 'warn'));
			}
			if (progress.cancelled || this.adding.get(typeId) !== progress) {
				return;
			}
			const message = messageOf(error);
			this.adding.set(typeId, { ...progress, step: 'failed', message });
			this.changed(typeId);
			throw new Error(message, { cause: error });
		}
		if (progress.cancelled || this.adding.get(typeId) !== progress) {
			if (!primary) {
				await this.forgetAccount(record.id, true);
			}
			return;
		}
		// Sign-in takes minutes; a rename may have taken the prefix meanwhile.
		const late = nameProblem({ owners: this.options.owners(), self: record.id, group: typeId, base: typeId, typeName: base.displayName, name, reserved: this.options.reservedBases() });
		if (late) {
			if (!primary) {
				await this.forgetAccount(record.id, true).catch(cleanup => this.options.install.log(`Could not clean up the account ${record.id}: ${messageOf(cleanup)}`, 'warn'));
			}
			this.adding.set(typeId, { ...progress, step: 'failed', message: late });
			this.changed(typeId);
			throw new Error(late);
		}
		await this.options.writeConfig(accountsKey(typeId), [...this.accounts(typeId).filter(item => item.id !== record.id), record]);
		await this.options.state.update(`signedIn.${record.id}`, true);
		this.adding.delete(typeId);
		this.options.host.refreshAgent?.(record.id);
		await this.options.host.publishModels?.(record.id);
		this.changed(typeId);
	}

	async renameAccount(key: string, name: string): Promise<void> {
		const { adapter, typeId, record } = this.addedAccount(key);
		const problem = nameProblem({ owners: this.options.owners(), self: key, group: typeId, base: typeId, typeName: this.adapter(typeId).displayName, name, reserved: this.options.reservedBases() });
		if (problem) {
			throw new Error(problem);
		}
		const prefix = prefixFor(typeId, name);
		for (const [pendingType, pending] of this.adding) {
			if (pending.step !== 'failed' && prefixFor(pendingType, pending.name) === prefix) {
				throw new Error(`\`${prefix}/\` is already used by an account being added. Choose another name.`);
			}
		}
		await this.replaceRecord(typeId, { ...record, name: name.trim(), prefix, aliases: aliasesAfterRename(record, prefix) }, adapter.id);
	}

	async removeAccountAlias(key: string, alias: string): Promise<void> {
		const { adapter, typeId, record } = this.addedAccount(key);
		if (!record.aliases.includes(alias)) {
			return;
		}
		await this.replaceRecord(typeId, { ...record, aliases: record.aliases.filter(item => item !== alias) }, adapter.id);
	}

	private addedAccount(key: string): { adapter: AgentAdapter; typeId: string; record: AccountRecord } {
		const adapter = this.adapter(key);
		const typeId = typeIdOf(adapter);
		const record = this.accounts(typeId).find(item => item.id === adapter.id);
		if (!record) {
			throw new Error(`${adapter.displayName} is not an account that was added.`);
		}
		return { adapter, typeId, record };
	}

	private async replaceRecord(typeId: string, record: AccountRecord, key: string): Promise<void> {
		await this.options.writeConfig(accountsKey(typeId), this.accounts(typeId).map(item => item.id === record.id ? record : item));
		this.options.host.refreshAgent?.(key);
		await this.options.host.publishModels?.(key);
		this.changed(typeId);
	}

	/**
	 * The proof an account needs: a finished sign-in and a usage read. The primary account
	 * runs on the agent's own sign-in, which may already work; a read that shows its limits
	 * proves that without asking the user to sign in again.
	 */
	private async signInAndRead(id: string, primary: boolean, progress: AddAccountProgress & { cancelled?: boolean }): Promise<void> {
		const adapter = this.adapter(id);
		const cancelled = (): boolean => progress.cancelled === true;
		let provenBefore = false;
		if (primary && adapter.usage) {
			await this.refreshUsage(id, true);
			provenBefore = this.options.usage.get(id).signedIn === true;
		}
		if (cancelled()) {
			throw new Error('Cancelled.');
		}
		if (provenBefore) {
			return;
		}
		const outcome = await this.options.host.signIn(id);
		if (cancelled()) {
			throw new Error('Cancelled.');
		}
		if (!outcome.ok) {
			throw new Error(outcome.message ?? 'The sign-in was not finished.');
		}
		this.setStep(progress, 'usage');
		if (!adapter.usage) {
			return;
		}
		await this.refreshUsage(id, true);
		if (cancelled()) {
			throw new Error('Cancelled.');
		}
		const usage = this.options.usage.get(id);
		if (usage.status !== 'ok') {
			throw new Error(usage.error ? `The usage could not be read: ${usage.error}` : 'The usage could not be read, so the sign-in could not be confirmed.');
		}
	}

	private setStep(progress: AddAccountProgress & { cancelled?: boolean }, step: AddAccountProgress['step']): void {
		(progress as { step: AddAccountProgress['step'] }).step = step;
		for (const [typeId, entry] of this.adding) {
			if (entry === progress) {
				this.changed(typeId);
			}
		}
	}

	async cancelAddAccount(typeId: string): Promise<void> {
		const progress = this.adding.get(typeId);
		if (!progress) {
			return;
		}
		this.adding.delete(typeId);
		this.changed(typeId);
		if (progress.step === 'failed') {
			return;
		}
		progress.cancelled = true;
		await this.options.host.cancelSignIn?.(progress.accountId);
	}

	async removeAccount(accountIdToRemove: string): Promise<void> {
		const adapter = this.adapter(accountIdToRemove);
		const typeId = typeIdOf(adapter);
		if (!this.isAdded(adapter.id)) {
			throw new Error(`${adapter.displayName} is not an account that was added.`);
		}
		await this.forgetAccount(adapter.id, adapter.id !== typeId);
		await this.options.writeConfig(accountsKey(typeId), this.accounts(typeId).filter(record => record.id !== adapter.id));
		this.options.host.refreshAgent?.(adapter.id);
		await this.options.host.publishModels?.(adapter.id);
		this.changed(typeId);
	}

	/**
	 * Drops what the hub keeps for an account. Every account's folder holds its sign-in and
	 * chats and is removed, the default account's included; an extra account's config entries
	 * are cleared as well.
	 */
	private async forgetAccount(id: string, extra: boolean): Promise<void> {
		const { host, state } = this.options;
		const root = path.resolve(this.options.accountsDir);
		const folder = path.resolve(root, id);
		if (path.dirname(folder) !== root) {
			throw new Error(`The account "${id}" does not have a valid id, so nothing was removed.`);
		}
		await host.closeSessions?.(id);
		if (extra) {
			await host.accountRemoved?.(id);
		}
		// Windows keeps a program's files locked for a moment after it exits.
		await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		if (extra) {
			await this.options.writeConfig(`agents.${id}`, undefined);
		} else {
			await host.restartAgent?.(id);
		}
		await this.options.secrets.delete(id);
		for (const key of [`signedIn.${id}`, signInNoticeKey(id), `server.models.${id}`, `acpHub.savedSessions.${id}`, `acpHub.forkNotice.${id}`]) {
			await state.update(key, undefined);
		}
		await new ModelNames(state).forget(id);
	}

	accountsEnabled(typeId: string): boolean {
		return this.options.settings.get<boolean>(settingKey(typeId, ACCOUNTS_ENABLED_KEY)) ?? true;
	}

	async setAccountsEnabled(typeId: string, enabled: boolean): Promise<void> {
		await this.options.writeConfig(settingKey(typeId, ACCOUNTS_ENABLED_KEY), enabled);
		this.options.host.refreshAgent?.(typeId);
		for (const record of this.accounts(typeId)) {
			this.options.host.refreshAgent?.(record.id);
		}
	}

	private get platform(): NodeJS.Platform {
		return this.options.platform ?? process.platform;
	}

	usage(agentId: string): UsageState {
		const adapter = this.adapter(agentId);
		const state = this.options.usage.get(agentId);
		return adapter.usage ? state : { ...state, status: 'unsupported' };
	}

	async refreshUsage(agentId: string, force = true): Promise<void> {
		const adapter = this.adapter(agentId);
		const launch = await this.options.host.launchOf(adapter);
		if (!launch || (this.switchingAccount && this.options.host.sharedSignIn?.agentId === agentId)) { return; }
		await this.options.usage.refresh(adapter, {
			launch,
			ready: () => this.options.host.prepareAgent?.(agentId) ?? Promise.resolve(false),
			askAgent: prompt => this.options.host.askAgent?.(agentId, prompt) ?? Promise.resolve(undefined),
		}, force);
	}

	onUsageChange(listener: (agentId: string) => void): { dispose(): void } {
		this.changeListeners.add(listener);
		return { dispose: () => { this.changeListeners.delete(listener); } };
	}

	refresh(agentId: string): void {
		this.changed(agentId);
	}

	private changed(agentId: string): void {
		for (const listener of [...this.changeListeners]) {
			listener(agentId);
		}
	}

	private adapter(agentId: string): AgentAdapter {
		const adapter = this.options.adapters.find(item => item.id === agentId);
		if (!adapter) { throw new Error(`Unknown agent: ${agentId}`); }
		return adapter;
	}

	/** The install environment with the agent's own settings, which its install may read. */
	private installEnvironment(adapter: AgentAdapter): InstallEnvironment {
		return { ...this.options.install, settings: this.readSettings(adapter.id) };
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
