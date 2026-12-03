/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentAdapter } from '../core/adapter';
import { PER_ACCOUNT_SETTINGS, isExtraAccount, typeDisplayNameOf, typeIdOf } from '../core/accounts';
import { canUninstall } from '../core/installers';
import type { UsageState } from '../engine/chat/usage';
import type { ControlSurface } from '../engine/control/ControlService';
import type { ProviderControl, ProviderOutcome } from '../engine/providers/control';
import type { AddingAccountView, AgentCardState, ControlAction, ControlState, ModelsSurface, ProviderCardState, ProviderTypeView, ServerSurface, SettingValue, SettingView, UsageHistorySurface, UsageView } from './messages';

type ProviderAction = Extract<ControlAction, { type: 'addProvider' | 'dismissProviderAdd' | 'removeProvider' | 'renameProvider' | 'removeProviderAlias' | 'setProviderEnabled' | 'replaceProviderKey' | 'setProviderBaseUrl' | 'setProviderHeaders' | 'refreshProviderModels' | 'refreshProviderUsage' }>;

const PROVIDER_ACTIONS: ReadonlySet<string> = new Set(['addProvider', 'dismissProviderAdd', 'removeProvider', 'renameProvider', 'removeProviderAlias', 'setProviderEnabled', 'replaceProviderKey', 'setProviderBaseUrl', 'setProviderHeaders', 'refreshProviderModels', 'refreshProviderUsage']);

function isProviderAction(action: ControlAction): action is ProviderAction {
	return PROVIDER_ACTIONS.has(action.type);
}

/** The page sends JSON that nothing else has checked, so each field an action needs is tested before it is used. */
function providerActionValid(action: Record<string, unknown>): boolean {
	const strings = (...names: string[]) => names.every(name => typeof action[name] === 'string');
	switch (action.type) {
		case 'addProvider': return strings('providerType', 'label', 'key');
		case 'dismissProviderAdd': return strings('providerType');
		case 'replaceProviderKey': return strings('providerId', 'key');
		case 'renameProvider': return strings('providerId', 'label');
		case 'removeProviderAlias': return strings('providerId', 'alias');
		case 'setProviderBaseUrl': return strings('providerId', 'baseUrl');
		case 'setProviderEnabled': return strings('providerId') && typeof action.enabled === 'boolean';
		case 'setProviderHeaders': {
			const headers = action.headers;
			return strings('providerId') && typeof headers === 'object' && headers !== null && !Array.isArray(headers)
				&& Object.values(headers).every(value => typeof value === 'string');
		}
		default: return strings('providerId');
	}
}

/** The usage a card shows, from what the engine knows of one agent or provider. */
function usageViewOf(usage: UsageState): UsageView {
	return {
		status: usage.status,
		windows: [...(usage.reading?.windows ?? []), ...usage.extraWindows,
			...(usage.lastModelCall ? [{ label: 'Last model call cache hit rate', usedPercent: usage.lastModelCall.hitRate }] : [])],
		note: usage.reading?.note,
		error: usage.error,
		fetchedAt: usage.fetchedAt,
		cacheMisses: usage.cacheMisses,
	};
}

/** What the page asks of the host it runs in; neither part touches a window or a DOM. */
export interface ControlPageHost {
	/** Opens a URL in the host's browser. */
	openExternal(url: string): Promise<void>;
	/** Copies text to the host's clipboard. */
	copyToClipboard(text: string): Promise<void>;
}

/** A settings section that applies to every agent, with the value it takes when nothing is stored. */
const GLOBAL_SETTINGS: Array<Omit<SettingView, 'value'> & { default: SettingValue }> = [
	{
		key: 'resume.transcriptDetail',
		label: 'Restored chat detail',
		description: 'How an earlier chat is restored when it has no saved agent session, or when a chat switches to another agent.',
		type: 'enum',
		default: 'full',
		options: ['compact', 'full'],
		optionDescriptions: [
			'Messages and the names of tools that ran, without results.',
			'All message text, tool arguments and results, without character limits. May exceed the model context window.',
		],
	},
	{
		key: 'resume.transcriptMaxCharacters',
		label: 'Restored chat size limit',
		description: 'Maximum characters restored in compact mode; the oldest messages are dropped first. Ignored in full mode.',
		type: 'number',
		default: 40000,
	},
	{
		key: 'resume.transcriptMaxToolResultCharacters',
		label: 'Restored tool result limit',
		description: 'Saved per-result limit. Full mode ignores this value; compact mode omits tool results.',
		type: 'number',
		default: 4000,
	},
];

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * One page's worth of state and behaviour over a `ControlSurface`: the actions
 * the page sends, the card each agent deserves, and the snapshots it draws.
 * A sidebar in a window and a tab in a browser drive this same class.
 */
export class ControlPage {
	private readonly installing = new Set<string>();
	private readonly busy = new Map<string, string>();
	/** Percent done of each running install that can tell; others show an endless bar. */
	private readonly installProgress = new Map<string, number>();
	private readonly errors = new Map<string, string>();
	private readonly signInUrls = new Map<string, { url: string; message: string; codeEntry?: boolean }>();
	private readonly listeners = new Set<(state: ControlState) => void | Promise<void>>();
	private readonly enabledWrites = new Map<string, Promise<void>>();
	private visibleAgents: Set<string> | undefined;
	private stateVersion = 0;

	/** What the last Models action did; it stays until the next one. */
	private notice: string | undefined;
	private refreshing = false;
	private modelsQueue: Promise<void> = Promise.resolve();

	private readonly providerBusy = new Map<string, string>();
	private readonly providerErrors = new Map<string, string>();
	/** What the last Add provider said, when it had something to say. */
	private providerNotice: string | undefined;

	constructor(private readonly control: ControlSurface, private readonly host: ControlPageHost, private readonly models?: ModelsSurface, private readonly usage?: UsageHistorySurface, private readonly server?: ServerSurface, private readonly providers?: ProviderControl) {
		providers?.onChange(() => { void this.publish(); });
		control.onUsageChange(agentId => {
			// A provider's turn also lands here; it has no sign-in, and the surface knows only agents.
			// A read that proves the account makes an earlier sign-in complaint stale.
			if (control.agents().some(adapter => adapter.id === agentId) && control.usage(agentId).signedIn === true) {
				this.errors.delete(agentId);
			}
			void this.publish();
		});
		this.usage?.onDidChange(() => { void this.publish(); });
		control.agentHostTools?.()?.onDidChange(() => { void this.publish(); });
		control.onSignInUrl?.((agentId, prompt) => this.showSignInUrl(agentId, prompt));
	}

	/** Registers where the snapshots go; the returned function unregisters. */
	onState(listener: (state: ControlState) => void | Promise<void>): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	/** Redraws for a change the host learned of outside the page, such as an expired sign-in. */
	refresh(): void {
		void this.publish();
	}

	/** Shows the page an agent wants the user to open to sign in, opening it too; `undefined` clears it. */
	showSignInUrl(adapterId: string, prompt: { url: string; message: string; codeEntry?: boolean } | undefined): void {
		if (prompt) {
			this.signInUrls.set(adapterId, prompt);
			void this.host.openExternal(prompt.url);
		} else if (!this.signInUrls.delete(adapterId)) {
			return;
		}
		void this.publish();
	}

	/** Runs one action the page sent. */
	async handle(action: ControlAction): Promise<void> {
		if (action.type === 'ready') {
			await this.publish();
			return;
		}
		if (action.type === 'setGlobalSetting') {
			if (GLOBAL_SETTINGS.some(spec => spec.key === action.key)) {
				await this.control.writeGlobalSetting(action.key, action.value);
				await this.publish();
			}
			return;
		}

		if (action.type === 'setProviderName' || action.type === 'setModelName' || action.type === 'refreshModels') {
			await this.runModels(action);
			return;
		}

		if (isProviderAction(action)) {
			if (this.providers && providerActionValid(action as unknown as Record<string, unknown>)) {
				await this.handleProvider(action, this.providers);
			}
			return;
		}

		if (action.type === 'showAgentHost' || action.type === 'setToolGroup' || action.type === 'setHubGroup' || action.type === 'setToolApp' || action.type === 'rescanApps') {
			await this.handleAgentHost(action);
			return;
		}

		if (action.type === 'setServerPort') {
			const port = action.port;
			if (this.server && !this.server.view().portFromEnv && Number.isInteger(port) && port >= 1 && port <= 65_535) {
				await this.server.setPort(port);
				await this.publish();
			}
			return;
		}

		if (action.type === 'restartServer') {
			this.server?.restart();
			return;
		}

		if (action.type === 'startServer') {
			// A page served over HTTP is answered by the server already, so only a window starts one.
			return;
		}

		if (action.type === 'setRetentionDays') {
			if (this.usage) {
				await this.usage.setRetentionDays(action.days);
				await this.publish();
			}
			return;
		}

		const adapter = this.control.agents().find(item => item.id === action.agentId);
		if (!adapter) {
			return;
		}

		switch (action.type) {
			case 'addAccount':
				this.errors.delete(adapter.id);
				await this.publish();
				try {
					await this.control.addAccount(adapter.id, action.name);
				} catch (error) {
					// A flow that started shows its failure in its own panel; a name refused up front lands on the card.
					if (this.control.addProgress(adapter.id)?.step !== 'failed') {
						this.errors.set(adapter.id, errorText(error));
					}
				}
				await this.publish();
				return;
			case 'cancelAddAccount':
				await this.control.cancelAddAccount(adapter.id);
				await this.publish();
				return;
			case 'removeAccount': {
				// A refusal lands on the card of the account's type, which is the card on screen.
				const owner = this.control.agents().find(item => item.id === typeIdOf(adapter)) ?? adapter;
				await this.runBusy(owner, undefined, () => this.control.removeAccount(adapter.id));
				return;
			}
			case 'renameAccount':
				await this.runBusy(adapter, undefined, () => this.control.renameAccount(adapter.id, action.name));
				return;
			case 'removeAccountAlias':
				await this.runBusy(adapter, undefined, () => this.control.removeAccountAlias(adapter.id, action.alias));
				return;
			case 'setAccountsEnabled':
				await this.runBusy(adapter, undefined, () => this.control.setAccountsEnabled(adapter.id, action.enabled));
				return;
			case 'addAgent':
			case 'removeAgent': {
				await this.ensureVisibleAgents();
				if (action.type === 'addAgent') {
					this.visibleAgents!.add(adapter.id);
				} else {
					this.visibleAgents!.delete(adapter.id);
				}
				await this.control.saveVisibleAgents([...this.visibleAgents!]);
				await this.publish();
				return;
			}
			case 'install':
				await this.install(adapter);
				return;
			case 'uninstall':
				// An account copy shares the program of its type, so it has nothing of its own to remove.
				if (!isExtraAccount(adapter) && !this.installing.has(adapter.id)) {
					await this.runBusy(adapter, 'Uninstalling...', async () => { await this.control.uninstall(adapter.id); });
				}
				return;
			case 'signIn':
				await this.signIn(adapter);
				return;
			case 'submitSignInCode':
				if (!this.control.submitSignInCode(adapter.id, action.code)) {
					this.errors.set(adapter.id, 'No sign-in is waiting for that code. Choose Sign in again.');
					await this.publish();
				}
				return;
			case 'refreshUsage':
				await this.control.refreshUsage(adapter.id);
				return;
			case 'setEnabled': {
				const previous = this.enabledWrites.get(adapter.id) ?? Promise.resolve();
				const write = previous.then(() => this.runBusy(adapter, undefined, () => this.control.setEnabled(adapter.id, action.enabled)));
				this.enabledWrites.set(adapter.id, write);
				await write;
				if (this.enabledWrites.get(adapter.id) === write) {
					this.enabledWrites.delete(adapter.id);
				}
				return;
			}
			case 'copySignInUrl':
			case 'openSignInUrl': {
				// The stored URL is used, never one that came from the page.
				const prompt = this.signInUrls.get(adapter.id);
				if (prompt) {
					await (action.type === 'copySignInUrl' ? this.host.copyToClipboard(prompt.url) : this.host.openExternal(prompt.url));
				}
				return;
			}
			case 'setSetting':
				await this.runBusy(adapter, undefined, () => this.control.writeSetting(adapter.id, action.key, action.value));
				return;
		}
	}

	/** The snapshot the page draws now. */
	async state(): Promise<ControlState> {
		await this.ensureVisibleAgents();
		const agents: AgentCardState[] = [];
		for (const adapter of this.control.agents()) {
			// An extra account that is still being added shows as the add panel of its type, not as a row.
			if (isExtraAccount(adapter) && !this.control.isAdded(adapter.id)) {
				continue;
			}
			agents.push(await this.buildCard(adapter));
		}
		const globalSettings: SettingView[] = GLOBAL_SETTINGS.map(({ default: fallback, ...spec }) => ({
			...spec,
			value: this.control.readGlobalSetting(spec.key) ?? fallback,
		}));
		const agentHost = this.control.agentHostTools?.()?.view();
		return {
			agents,
			globalSettings,
			...(agentHost ? { agentHost } : {}),
			...(this.models ? { models: await this.models.view(), notice: this.notice, refreshing: this.refreshing } : {}),
			...(this.usage ? { usage: await this.usage.view() } : {}),
			...(this.server ? { server: this.server.view() } : {}),
			...(this.providers ? { providers: await this.providerCards(this.providers), providerTypes: this.providerTypes(this.providers), providerNotice: this.providerNotice } : {}),
		};
	}

	private async handleAgentHost(action: Extract<ControlAction, { type: 'showAgentHost' | 'setToolGroup' | 'setHubGroup' | 'setToolApp' | 'rescanApps' }>): Promise<void> {
		const tools = this.control.agentHostTools?.();
		if (!tools) {
			return;
		}
		const raw = action as unknown as Record<string, unknown>;
		const strings = (...names: string[]) => names.every(name => typeof raw[name] === 'string' && raw[name] !== '');
		switch (action.type) {
			case 'showAgentHost':
				await tools.markSeen();
				return;
			case 'setToolGroup':
				if (strings('accountId', 'groupId') && typeof raw.on === 'boolean') {
					await tools.setGroup(action.accountId, action.groupId, action.on);
				}
				return;
			case 'setHubGroup':
				if (strings('accountId', 'groupId') && typeof raw.on === 'boolean') {
					await tools.setHubGroup(action.accountId, action.groupId, action.on);
				}
				return;
			case 'setToolApp':
				if (strings('accountId', 'appId') && typeof raw.on === 'boolean') {
					await tools.setApp(action.accountId, action.appId, action.on);
				}
				return;
			case 'rescanApps':
				if (strings('accountId')) {
					await tools.scan(action.accountId);
				}
				return;
		}
	}

	/** The types the page can add, each with the add that runs or failed for it. */
	private providerTypes(providers: ProviderControl): ProviderTypeView[] {
		return providers.types().map(type => {
			const adding = providers.addProgress(type.type);
			return adding ? { ...type, adding: { ...adding } } : type;
		});
	}

	private async providerCards(providers: ProviderControl): Promise<ProviderCardState[]> {
		const cards: ProviderCardState[] = [];
		for (const provider of providers.list()) {
			cards.push({
				id: provider.id,
				type: provider.adapter.type,
				typeName: provider.adapter.displayName,
				label: provider.record.label,
				prefix: provider.prefix,
				aliases: [...provider.aliases],
				displayName: provider.displayName,
				vendor: provider.displayName,
				enabled: providers.isEnabled(provider.id),
				baseUrl: provider.baseUrl,
				defaultBaseUrl: provider.adapter.defaultBaseUrl,
				headers: { ...provider.headers },
				hasKey: await providers.hasKey(provider.id),
				keyStatus: providers.keyStatus(provider.id),
				modelCount: providers.modelCount(provider.id),
				usage: usageViewOf(providers.meters(provider.id)),
				busy: this.providerBusy.get(provider.id),
				error: this.providerErrors.get(provider.id),
			});
		}
		return cards;
	}

	private async handleProvider(action: ProviderAction, providers: ProviderControl): Promise<void> {
		switch (action.type) {
			case 'addProvider':
				this.providerNotice = undefined;
				try {
					const outcome = await providers.add(action.providerType, action.label, action.key);
					// A flow that started shows its failure in its own panel; a warning or a name refused up front is the notice.
					if (outcome.ok || providers.addProgress(action.providerType)?.step !== 'failed') {
						this.providerNotice = outcome.message;
					}
				} catch (error) {
					this.providerNotice = errorText(error);
				}
				await this.publish();
				return;
			case 'dismissProviderAdd':
				providers.dismissAdd(action.providerType);
				await this.publish();
				return;
			case 'removeProvider':
				await this.runProvider(action.providerId, 'Removing...', async () => { await providers.remove(action.providerId); });
				return;
			case 'renameProvider':
				await this.runProvider(action.providerId, undefined, () => providers.rename(action.providerId, action.label));
				return;
			case 'removeProviderAlias':
				await this.runProvider(action.providerId, undefined, () => providers.removeAlias(action.providerId, action.alias));
				return;
			case 'setProviderEnabled':
				await this.runProvider(action.providerId, undefined, async () => { await providers.setEnabled(action.providerId, action.enabled); });
				return;
			case 'replaceProviderKey':
				await this.runProvider(action.providerId, 'Checking the key...', () => providers.replaceKey(action.providerId, action.key));
				return;
			case 'setProviderBaseUrl':
				await this.runProvider(action.providerId, undefined, () => providers.setBaseUrl(action.providerId, action.baseUrl));
				return;
			case 'setProviderHeaders':
				await this.runProvider(action.providerId, undefined, () => providers.setHeaders(action.providerId, action.headers));
				return;
			case 'refreshProviderModels':
				await this.runProvider(action.providerId, 'Reading models...', () => providers.refreshModels(action.providerId));
				return;
			case 'refreshProviderUsage':
				await this.runProvider(action.providerId, undefined, () => providers.refreshMeters(action.providerId, true));
				return;
		}
	}

	/** Runs one operation on a provider's card; a refusal or a warning becomes the card's error line. */
	private async runProvider(id: string, busyText: string | undefined, operation: () => Promise<ProviderOutcome | void>): Promise<void> {
		this.providerErrors.delete(id);
		if (busyText) {
			this.providerBusy.set(id, busyText);
			await this.publish();
		}
		try {
			const outcome = await operation();
			if (outcome?.message) {
				this.providerErrors.set(id, outcome.message);
			}
		} catch (error) {
			this.providerErrors.set(id, errorText(error));
		}
		this.providerBusy.delete(id);
		await this.publish();
	}

	/** Runs the Models actions one after another: a save of several names sends them together, and each one rewrites the same value. */
	private runModels(action: Extract<ControlAction, { type: 'setProviderName' | 'setModelName' | 'refreshModels' }>): Promise<void> {
		const run = this.modelsQueue.then(() => this.runModelsNow(action));
		this.modelsQueue = run.catch(() => undefined);
		return run;
	}

	/** Runs one Models action; what it did, or why it failed, becomes the notice. */
	private async runModelsNow(action: Extract<ControlAction, { type: 'setProviderName' | 'setModelName' | 'refreshModels' }>): Promise<void> {
		if (!this.models || this.refreshing) {
			return;
		}
		if (action.type === 'refreshModels') {
			this.refreshing = true;
			await this.publish();
		}
		try {
			this.notice = action.type === 'setProviderName' ? await this.models.setProviderName(action.agentId, action.name)
				: action.type === 'setModelName' ? await this.models.setModelName(action.agentId, action.model, action.name)
					: await this.models.refresh();
		} catch (error) {
			this.notice = errorText(error);
		}
		this.refreshing = false;
		await this.publish();
	}

	/** Hands a fresh snapshot to every listener, unless a newer one already went out. */
	async publish(): Promise<void> {
		if (this.listeners.size === 0) {
			return;
		}
		const version = ++this.stateVersion;
		const state = await this.state();
		if (version !== this.stateVersion) {
			return;
		}
		for (const listener of [...this.listeners]) {
			await listener(state);
		}
	}

	private async install(adapter: AgentAdapter): Promise<void> {
		if (this.installing.has(adapter.id)) {
			return;
		}
		this.installing.add(adapter.id);
		this.errors.delete(adapter.id);
		this.busy.set(adapter.id, 'Installing...');
		try {
			// Reveal a newly offered agent while it installs, so progress and failures remain visible.
			await this.ensureVisibleAgents();
			this.visibleAgents!.add(typeIdOf(adapter));
			await this.control.saveVisibleAgents([...this.visibleAgents!]);
			await this.publish();
			await this.control.install(adapter.id, (message, fraction) => {
				this.busy.set(adapter.id, message);
				if (fraction !== undefined) {
					this.installProgress.set(adapter.id, fraction);
				}
				void this.publish();
			});
		} catch (error) {
			this.errors.set(adapter.id, `Install failed: ${errorText(error)}`);
		}
		this.installing.delete(adapter.id);
		this.installProgress.delete(adapter.id);
		this.busy.delete(adapter.id);
		await this.publish();
	}

	private async signIn(adapter: AgentAdapter): Promise<void> {
		await this.runBusy(adapter, 'Signing in...', async () => {
			const result = await this.control.signIn(adapter.id);
			if (!result.ok) {
				throw new Error(result.message ?? 'Sign-in did not complete.');
			}
		});
	}

	/** Runs one operation on a card, showing the busy text and turning a failure into the card's error line. */
	private async runBusy(adapter: AgentAdapter, busyText: string | undefined, operation: () => Promise<void>): Promise<void> {
		this.errors.delete(adapter.id);
		if (busyText) {
			this.busy.set(adapter.id, busyText);
			await this.publish();
		}
		try {
			await operation();
		} catch (error) {
			this.errors.set(adapter.id, errorText(error));
		}
		this.busy.delete(adapter.id);
		await this.publish();
	}

	private async buildCard(adapter: AgentAdapter): Promise<AgentCardState> {
		const installState = await this.control.installState(adapter.id);
		const installAction = await this.control.installAction(adapter.id);
		const signedIn = await this.control.isSignedIn(adapter.id);
		const signInNotice = this.control.signInNotice(adapter.id);
		const usage = this.control.usage(adapter.id);
		const settings = this.control.readSettings(adapter.id);

		const isAccount = isExtraAccount(adapter);
		const typeId = typeIdOf(adapter);
		const settingViews: SettingView[] = adapter.settings
			.filter(spec => !isAccount || PER_ACCOUNT_SETTINGS.has(spec.key))
			.map(spec => ({
				key: spec.key,
				label: spec.label,
				description: spec.description,
				type: spec.type,
				value: settings[spec.key] ?? spec.default,
				options: spec.options,
				optionDescriptions: spec.optionDescriptions,
				...(PER_ACCOUNT_SETTINGS.has(spec.key) ? { perAccount: true } : {}),
			}));

		const added = this.control.isAdded(adapter.id);
		const record = added ? this.control.accounts(typeId).find(item => item.id === adapter.id) : undefined;
		const progress = isAccount ? undefined : this.control.addProgress(adapter.id);
		const adding: AddingAccountView | undefined = progress && {
			name: progress.name,
			accountId: progress.accountId,
			step: progress.step,
			...(progress.message ? { message: progress.message } : {}),
			...(progress.step === 'signIn' && this.signInUrls.get(progress.accountId) ? { signInUrl: this.signInUrls.get(progress.accountId) } : {}),
		};

		return {
			id: adapter.id,
			// The card names the type; the account's own name goes in `accountName`, so no label repeats it.
			displayName: typeDisplayNameOf(adapter),
			vendor: adapter.vendor,
			...(isAccount ? { accountOf: typeId } : {}),
			...(added ? { accountName: record?.name ?? adapter.accountName ?? '' } : {}),
			...(record ? { prefix: record.prefix, aliases: [...record.aliases] } : {}),
			added,
			...(!isAccount ? { accountsEnabled: this.control.accountsEnabled(adapter.id), canAddAccount: this.control.canAddAccount(adapter.id) } : {}),
			...(adding ? { adding } : {}),
			...(adapter.exampleModels ? { exampleModels: [...adapter.exampleModels] } : {}),
			install: this.installing.has(typeId) ? 'installing' : installState,
			...(installAction ? { installAction } : {}),
			removable: !isAccount && canUninstall(adapter),
			signedIn: signedIn === undefined ? 'unknown' : signedIn ? 'yes' : 'no',
			...(signInNotice ? { signInNotice } : {}),
			enabled: this.control.isEnabled(adapter.id),
			visible: this.visibleAgents!.has(typeId),
			settings: settingViews,
			usage: usageViewOf(usage),
			busy: this.busy.get(adapter.id),
			installPercent: this.installProgress.get(adapter.id),
			signInUrl: this.signInUrls.get(adapter.id),
			error: this.errors.get(adapter.id),
		};
	}

	private async ensureVisibleAgents(): Promise<void> {
		if (this.visibleAgents) {
			return;
		}
		const saved = this.control.visibleAgents();
		if (saved) {
			this.visibleAgents = new Set(saved);
			return;
		}
		const installed: string[] = [];
		for (const adapter of this.control.agents()) {
			if (!isExtraAccount(adapter) && await this.control.installState(adapter.id) === 'installed') {
				installed.push(adapter.id);
			}
		}
		this.visibleAgents ??= new Set(installed);
		await this.control.saveVisibleAgents([...this.visibleAgents]);
	}
}
