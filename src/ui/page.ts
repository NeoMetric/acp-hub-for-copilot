/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/// <reference lib="dom" />

import { attentionOf } from './attention';
import { renderDocsView } from './docs';
import type { AgentCardState, AgentHostToolsView, ModelsView, ProviderCardState, ProviderTypeView, ServerView, SettingValue, SettingView, UsageHistoryView } from './messages';
import { accountDisabled, accountRowsOf, agentNameCheck, agentRenameCheck, providerNameCheck, providerRenameCheck, renderAttention, renderNameError, renderNameIds, type NameCheck, renderCards, renderModels, renderProviders, renderServerDown, renderServerPanels, renderTopBar, renderUsageView, type PageView, type UsageRange } from './render';
import { renderSettingsPage, settingsPositionsOf, type SettingsPosition } from './settingsView';
import type { ControlTransport } from './transport';

/**
 * The page itself, with no host in it: it draws what the transport hands it and
 * sends what the user does back over the same transport. A webview view and a
 * browser tab differ only in the transport build, never here.
 */
export function mountPage(transport: ControlTransport, root: HTMLElement): void {
	let agents: AgentCardState[] = [];
	let globalSettings: SettingView[] = [];
	let models: ModelsView | undefined;
	let usage: UsageHistoryView | undefined;
	let server: ServerView | undefined;
	let agentHost: AgentHostToolsView | undefined;
	/** Why the host reaches no server, and whether it is starting one; the page is only this while it does not. */
	let linkError: string | undefined;
	let starting = false;
	/** The port as typed in Server settings, and why it was not sent, so a redraw does not wipe either. */
	let draftPort: string | undefined;
	let portError: string | undefined;
	let notice: string | undefined;
	let refreshing = false;
	let view: PageView = 'agents';
	/** Where the Settings view stands; kept while the page shows another view, so coming back lands there. */
	let settingsAt: SettingsPosition = 'chat';
	/** The Agent host rows whose tool names are open, by row key. */
	const openToolRows = new Set<string>();
	/** The agent whose provider and model names are inputs in the Models view, if any. */
	let editing: string | undefined;
	/** The range and the filters of the Usage view; they stay here, so changing one costs no round trip. */
	let usageRange: UsageRange = '30';
	const usageAgents = new Set<string>();
	const usageWorkspaces = new Set<string>();

	/** The sign-in code typed for each agent, kept until it is sent. */
	const codeDrafts = new Map<string, string>();
	/** Accounts whose removal waits for a second click, and the name typed to add one, by agent type. */
	const confirmRemove = new Set<string>();
	const nameDrafts = new Map<string, string>();
	/** The name last sent with addAccount, by type id, until an account of that name shows up. */
	const pendingAdds = new Map<string, string>();
	/** The agent types whose add panel is open. */
	const addOpen = new Set<string>();
	/** The accounts whose rename panel is open, the name typed in each, and the name last sent, until the state shows it. */
	const renameOpen = new Set<string>();
	const renameDrafts = new Map<string, string>();
	const pendingRenames = new Map<string, string>();

	/** The key-based providers and the types that can be added; the Providers section is drawn only when the host has them. */
	let providers: ProviderCardState[] | undefined;
	let providerTypes: ProviderTypeView[] = [];
	let providerNotice: string | undefined;
	let localProviderNotice: string | undefined;
	const addingProviders = new Set<string>();
	/** The provider types whose add panel is open. */
	const providerAddOpen = new Set<string>();
	const providerSettings = new Set<string>();
	const providerLabels = new Map<string, string>();
	const providerRenameOpen = new Set<string>();
	const providerRenameDrafts = new Map<string, string>();
	const pendingProviderRenames = new Map<string, string>();
	const providerAddKeys = new Map<string, string>();
	const pendingProviderAdds = new Map<string, string>();
	const providerKeyEntry = new Set<string>();
	const providerKeyDrafts = new Map<string, string>();
	const confirmRemoveProvider = new Set<string>();
	const urlDrafts = new Map<string, string>();
	const headerDrafts = new Map<string, Array<[string, string]>>();

		function toggle(set: Set<string>, value: string | undefined, on: boolean): void {
			if (value === undefined) {
				return;
			}
			if (on) {
				set.add(value);
			} else {
				set.delete(value);
			}
		}


	function restoreCodeDrafts(): void {
		for (const input of Array.from(root.querySelectorAll?.('input[data-code-input]') ?? []) as HTMLInputElement[]) {
			if (input.dataset?.codeInput) {
				input.value = codeDrafts.get(input.dataset.agent ?? '') ?? '';
			}
		}
	}

	function submitSignInCode(agentId: string): void {
		const code = (codeDrafts.get(agentId) ?? '').trim();
		if (code) {
			codeDrafts.delete(agentId);
			transport.send({ type: 'submitSignInCode', agentId, code });
			draw();
		}
	}

	function restoreNameDrafts(): void {
		for (const input of Array.from(root.querySelectorAll?.('input[data-account-name]') ?? []) as HTMLInputElement[]) {
			// Without a draft the field keeps what the card drew, such as the name of a failed attempt.
			const draft = nameDrafts.get(input.dataset?.agent ?? '');
			if (input.dataset?.accountName !== undefined && draft !== undefined) {
				input.value = draft;
			}
		}
	}

	function agentCheckOf(typeId: string, name: string): NameCheck | undefined {
		const type = agents.find(agent => agent.id === typeId);
		return type && agentNameCheck(type, accountRowsOf(type, agents.filter(agent => agent.accountOf === typeId)), name);
	}

	function renameCheckOf(agentId: string, name: string): NameCheck | undefined {
		const entry = agents.find(agent => agent.id === agentId);
		const typeId = entry?.accountOf ?? agentId;
		const type = agents.find(agent => agent.id === typeId);
		return entry && type && agentRenameCheck(type, entry, accountRowsOf(type, agents.filter(agent => agent.accountOf === typeId)), name);
	}

	function providerCheckOf(providerType: string, name: string): NameCheck | undefined {
		const type = providerTypes.find(item => item.type === providerType);
		if (!type) {
			return undefined;
		}
		return providerNameCheck(type, providers?.filter(provider => provider.type === providerType) ?? [], name);
	}

	function providerRenameCheckOf(providerId: string, name: string): NameCheck | undefined {
		const account = providers?.find(provider => provider.id === providerId);
		if (!account) {
			return undefined;
		}
		const type = providerTypes.find(item => item.type === account.type) ?? { type: account.type, displayName: account.typeName, defaultBaseUrl: account.defaultBaseUrl };
		return providerRenameCheck(type, account, providers?.filter(provider => provider.type === account.type) ?? [], name);
	}

	/** Whether two names are the same name: they compare after trimming and lowercasing. */
	function sameName(first: string, second: string): boolean {
		return first.trim().toLowerCase() === second.trim().toLowerCase();
	}

	function closeRename(agentId: string): void {
		renameOpen.delete(agentId);
		renameDrafts.delete(agentId);
		pendingRenames.delete(agentId);
	}

	function saveRenameAccount(agentId: string): void {
		const current = agents.find(agent => agent.id === agentId)?.accountName ?? '';
		const name = (renameDrafts.get(agentId) ?? current).trim();
		if (sameName(name, current)) {
			closeRename(agentId);
			draw();
			return;
		}
		if (renameCheckOf(agentId, name)?.problem) {
			return;
		}
		// The panel stays until the state shows the new name, so a refused name is not lost.
		pendingRenames.set(agentId, name.toLowerCase());
		transport.send({ type: 'renameAccount', agentId, name });
		draw();
	}

	function closeProviderRename(providerId: string): void {
		providerRenameOpen.delete(providerId);
		providerRenameDrafts.delete(providerId);
		pendingProviderRenames.delete(providerId);
	}

	function saveRenameProvider(providerId: string): void {
		const current = providers?.find(provider => provider.id === providerId)?.label ?? '';
		const label = (providerRenameDrafts.get(providerId) ?? current).trim();
		if (sameName(label, current)) {
			closeProviderRename(providerId);
			draw();
			return;
		}
		if (providerRenameCheckOf(providerId, label)?.problem) {
			return;
		}
		pendingProviderRenames.set(providerId, label.toLowerCase());
		transport.send({ type: 'renameProvider', providerId, label });
		draw();
	}

	/** Checks a name as it is typed: the field, its message and ids, and the button that adds the account. No redraw, so the field keeps its focus. */
	function showNameCheck(input: HTMLInputElement, checkId: string, check: NameCheck | undefined, button: string, busy: boolean): void {
		if (!check) {
			return;
		}
		if (input.value.trim() && check.problem) {
			input.setAttribute?.('aria-invalid', 'true');
		} else {
			input.removeAttribute?.('aria-invalid');
		}
		const error = root.querySelector?.(`[data-name-error="${checkId}"]`);
		const message = renderNameError(check, input.value);
		// The error is a live region: rewriting the same message would make a screen reader say it again.
		if (error && error.innerHTML !== message) {
			error.innerHTML = message;
		}
		const ids = root.querySelector?.(`[data-name-ids="${checkId}"]`);
		if (ids) {
			ids.innerHTML = renderNameIds(check);
		}
		const submit = root.querySelector?.(button) as HTMLButtonElement | null | undefined;
		if (submit) {
			submit.disabled = busy || check.problem !== undefined;
		}
	}

	function addAccount(agentId: string): void {
		const type = agents.find(agent => agent.id === agentId);
		const name = (nameDrafts.get(agentId) ?? type?.adding?.name ?? '').trim();
		if (agentCheckOf(agentId, name)?.problem) {
			return;
		}
		// The draft stays until the state shows the account, so a refused name is not lost.
		pendingAdds.set(agentId, name.toLowerCase());
		transport.send({ type: 'addAccount', agentId, name });
		draw();
	}

	function closeAddAccount(agentId: string): void {
		addOpen.delete(agentId);
		nameDrafts.delete(agentId);
		pendingAdds.delete(agentId);
	}

	/** Copies on the page itself; the button says Copied for a moment. A page without clipboard access copies nothing. */
	function copyModelId(button: HTMLButtonElement): void {
		const id = button.dataset.id;
		if (!id || typeof navigator === 'undefined' || !navigator.clipboard) {
			return;
		}
		const label = button.title;
		navigator.clipboard.writeText(id).then(() => {
			button.title = 'Copied';
			button.setAttribute?.('aria-label', 'Copied');
			setTimeout(() => {
				button.title = label;
				button.setAttribute?.('aria-label', label);
			}, 1500);
		}, () => undefined);
	}

	function focusField(selector: string): void {
		(root.querySelector?.(selector) as HTMLInputElement | null | undefined)?.focus();
	}

	function renderSettings(): string {
		// A position the host no longer fills is left for good, so its return never shows the agent host's apps unseen.
		if (!settingsPositionsOf(agentHost !== undefined).includes(settingsAt)) {
			settingsAt = 'chat';
		}
		return renderSettingsPage({
			position: settingsAt,
			agents: agents.filter(agent => agent.accountOf === undefined && agent.visible),
			restored: globalSettings,
			models: models && renderModels(models, notice, { refreshing, editing }),
			agentHost,
			openTools: openToolRows,
			server: server && renderServerPanels(server, draftPort, portError),
		});
	}

	/** Opens Settings at a position; opening the agent host's counts its apps as seen. */
	function openSettings(position: SettingsPosition): void {
		view = 'settings';
		settingsAt = settingsPositionsOf(agentHost !== undefined).includes(position) ? position : 'chat';
		if (settingsAt === 'agentHost') {
			transport.send({ type: 'showAgentHost' });
		}
		draw();
	}

	function renderAgents(): string {
		const cards = renderCards(agents, { confirmRemove, nameDrafts, addOpen, renameOpen, renameDrafts });
		if (!providers) {
			return cards;
		}
		return cards + renderProviders(providers, providerTypes, {
			confirmRemove: confirmRemoveProvider, keyEntry: providerKeyEntry, adding: addingProviders, addOpen: providerAddOpen,
			addDrafts: providerLabels, renameOpen: providerRenameOpen, renameDrafts: providerRenameDrafts, openSettings: providerSettings, pendingAdds: pendingProviderAdds,
			urlDrafts, headerDrafts, notice: localProviderNotice ?? providerNotice,
		});
	}

	/** Keys are only ever in these fields and drafts; they are dropped the moment they are sent. */
	function restoreProviderKeys(): void {
		for (const input of Array.from(root.querySelectorAll?.('input[data-provider-add="key"], input[data-provider-field="key"]') ?? []) as HTMLInputElement[]) {
			if (input.dataset?.providerAdd === 'key') {
				input.value = providerAddKeys.get(input.dataset.providerType ?? '') ?? '';
			} else if (input.dataset?.providerField === 'key') {
				input.value = providerKeyDrafts.get(input.dataset.provider ?? '') ?? '';
			}
		}
	}

	function headerRowsOf(providerId: string): Array<[string, string]> {
		let rows = headerDrafts.get(providerId);
		if (!rows) {
			rows = Object.entries(providers?.find(provider => provider.id === providerId)?.headers ?? {});
			headerDrafts.set(providerId, rows);
		}
		return rows;
	}

	function addProvider(providerType: string): void {
		if (pendingProviderAdds.has(providerType)) {
			return;
		}
		const failedName = providerTypes.find(type => type.type === providerType)?.adding?.name;
		const label = (providerLabels.get(providerType) ?? failedName ?? '').trim();
		const key = (providerAddKeys.get(providerType) ?? '').trim();
		if (!key) {
			localProviderNotice = 'Enter an API key.';
			draw();
			return;
		}
		if (providerCheckOf(providerType, label)?.problem) {
			return;
		}
		localProviderNotice = undefined;
		// The label stays until the state shows the provider, so a refused add can be tried again.
		pendingProviderAdds.set(providerType, label.toLowerCase());
		providerAddKeys.delete(providerType);
		transport.send({ type: 'addProvider', providerType, label, key });
		draw();
	}

	function providerAccounts(providerId: string): ProviderCardState[] {
		const type = providers?.find(provider => provider.id === providerId)?.type;
		return providers?.filter(provider => provider.type === type) ?? [];
	}

	function replaceProviderKey(providerId: string): void {
		const key = (providerKeyDrafts.get(providerId) ?? '').trim();
		providerKeyEntry.delete(providerId);
		providerKeyDrafts.delete(providerId);
		if (key) {
			transport.send({ type: 'replaceProviderKey', providerId, key });
		}
		draw();
	}

	/** Handles a click on a provider card; false when the action is not one of theirs. */
	function providerClick(action: string | undefined, providerId: string, index: number, alias: string | undefined): boolean {
		switch (action) {
			case 'openRenameProvider':
				providerRenameOpen.add(providerId);
				providerRenameDrafts.delete(providerId);
				pendingProviderRenames.delete(providerId);
				draw();
				focusField(`input[data-rename-name][data-provider="${providerId}"]`);
				return true;
			case 'cancelRenameProvider':
				closeProviderRename(providerId);
				draw();
				return true;
			case 'saveRenameProvider':
				saveRenameProvider(providerId);
				return true;
			case 'removeProviderAlias':
				if (alias) {
					transport.send({ type: 'removeProviderAlias', providerId, alias });
				}
				return true;
			case 'showProviderKey':
				providerKeyEntry.add(providerId);
				draw();
				(root.querySelector?.(`input[data-provider-field="key"][data-provider="${providerId}"]`) as HTMLInputElement | null | undefined)?.focus();
				return true;
			case 'cancelProviderKey':
				providerKeyEntry.delete(providerId);
				providerKeyDrafts.delete(providerId);
				draw();
				return true;
			case 'replaceProviderKey':
				replaceProviderKey(providerId);
				return true;
			case 'removeProvider':
				confirmRemoveProvider.add(providerId);
				draw();
				return true;
			case 'cancelRemoveProvider':
				confirmRemoveProvider.delete(providerId);
				draw();
				return true;
			case 'confirmRemoveProvider':
				confirmRemoveProvider.delete(providerId);
				transport.send({ type: 'removeProvider', providerId });
				draw();
				return true;
			case 'saveProviderBaseUrl': {
				const provider = providers?.find(item => item.id === providerId);
				const typed = (urlDrafts.get(providerId) ?? provider?.baseUrl ?? '').trim();
				urlDrafts.delete(providerId);
				for (const account of providerAccounts(providerId)) {
					transport.send({ type: 'setProviderBaseUrl', providerId: account.id, baseUrl: typed === provider?.defaultBaseUrl ? '' : typed });
				}
				draw();
				return true;
			}
			case 'resetProviderBaseUrl':
				urlDrafts.delete(providerId);
				for (const account of providerAccounts(providerId)) {
					transport.send({ type: 'setProviderBaseUrl', providerId: account.id, baseUrl: '' });
				}
				draw();
				return true;
			case 'addHeaderRow':
				headerRowsOf(providerId).push(['', '']);
				draw();
				return true;
			case 'removeHeaderRow':
				headerRowsOf(providerId).splice(index, 1);
				draw();
				return true;
			case 'saveProviderHeaders': {
				const headers: Record<string, string> = {};
				for (const [name, value] of headerRowsOf(providerId)) {
					if (name.trim()) {
						headers[name.trim()] = value;
					}
				}
				headerDrafts.delete(providerId);
				for (const account of providerAccounts(providerId)) {
					transport.send({ type: 'setProviderHeaders', providerId: account.id, headers });
				}
				draw();
				return true;
			}
			case 'refreshProviderModels':
			case 'refreshProviderUsage':
				transport.send({ type: action, providerId });
				return true;
			default:
				return false;
		}
	}


	function draw(): void {
		if (linkError !== undefined) {
			root.innerHTML = `<div class="app">${renderServerDown(linkError, starting)}</div>`;
			return;
		}
		const available = { models: models !== undefined, usage: usage !== undefined, server: server !== undefined, agentHost: agentHost !== undefined };
		const body = view === 'usage' && usage
			? renderUsageView(usage, { range: usageRange, agents: usageAgents, workspaces: usageWorkspaces })
			: view === 'docs'
				? renderDocsView()
				: view === 'settings'
					? renderSettings()
					: renderAgents();
		const attention = attentionOf(agents, providers, agentHost);
		const signingIn = attention?.kind === 'signIn' && Boolean(agents.find(agent => agent.id === attention.targetId)?.busy);
		root.innerHTML = `<div class="app">${renderTopBar(view, available, server, false)}${renderAttention(attention, signingIn)}<main>${body}</main></div>`;
		restoreCodeDrafts();
		restoreNameDrafts();
		restoreProviderKeys();
		if (editing !== undefined) {
			const input = root.querySelector?.('input[data-models]') as HTMLInputElement | null | undefined;
			input?.focus();
			input?.select();
		}
	}

	/** Switches to the agents view and brings the card to the eye; the DOM calls are guarded for a root without them. */
	function showCard(id: string): void {
		view = 'agents';
		draw();
		const lookup = (selector: string) => root.querySelector?.(selector) as HTMLElement | null | undefined;
		const card = lookup(`section[data-agent="${id}"]`) ?? lookup(`[data-account="${id}"]`) ?? lookup(`[data-provider-account="${id}"]`) ?? lookup(`section[data-provider-card="${id}"]`);
		card?.scrollIntoView?.({ block: 'center' });
		card?.focus?.();
	}

	/** Sends the typed port when it is one, and otherwise keeps it in the field with the reason. */
	function saveServerPort(): void {
		const text = (draftPort ?? String(server?.savedPort ?? '')).trim();
		const port = Number(text);
		if (text === '' || !Number.isInteger(port) || port < 1 || port > 65_535) {
			portError = 'Enter a port from 1 to 65535.';
			draw();
			return;
		}
		portError = undefined;
		draftPort = undefined;
		transport.send({ type: 'setServerPort', port });
		draw();
	}

	function stopEditing(): void {
		if (editing !== undefined) {
			editing = undefined;
			draw();
		}
	}

	/** Sends each name that was changed in the inputs being edited, then turns them back into text. */
	function saveNames(): void {
		const inputs = Array.from(root.querySelectorAll?.('input[data-models]') ?? []) as HTMLInputElement[];
		for (const input of inputs) {
			if (input.value === input.defaultValue) {
				continue;
			}
			const { models: kind, agent, model } = input.dataset;
			if (kind === 'provider' && agent) {
				transport.send({ type: 'setProviderName', agentId: agent, name: input.value });
			} else if (kind === 'model' && agent && model !== undefined) {
				transport.send({ type: 'setModelName', agentId: agent, model, name: input.value });
			}
		}
		stopEditing();
	}

	function readSettingValue(input: HTMLInputElement | HTMLSelectElement): SettingValue {
		const type = input.dataset.type;
		if (type === 'boolean' && input instanceof HTMLInputElement) {
			return input.checked;
		}
		if (type === 'number') {
			return Number(input.value);
		}
		if (type === 'string-list') {
			return input.value.split(',').map(item => item.trim()).filter(item => item.length > 0);
		}
		return input.value;
	}

	root.addEventListener('click', event => {
		for (const help of Array.from(root.querySelectorAll?.('.setting-info[open]') ?? []) as HTMLElement[]) {
			if (!help.contains?.(event.target as Node)) {
				help.removeAttribute?.('open');
			}
		}
		const chip = (event.target as HTMLElement).closest('button[data-agent-filter], button[data-workspace-filter]') as HTMLButtonElement | null;
		if (chip?.dataset.agentFilter !== undefined || chip?.dataset.workspaceFilter !== undefined) {
			const pressed = chip.getAttribute('aria-pressed') !== 'true';
			if (chip.dataset.agentFilter !== undefined) {
				toggle(usageAgents, chip.dataset.agentFilter, pressed);
			} else if (chip.dataset.workspaceFilter !== undefined) {
				toggle(usageWorkspaces, chip.dataset.workspaceFilter, pressed);
			}
			draw();
			return;
		}
		const target = (event.target as HTMLElement).closest('button[data-action]') as HTMLButtonElement | null;
		if (!target || target.disabled) {
			return;
		}
		const action = target.dataset.action;
		const agentId = target.dataset.agent ?? '';
		const providerType = target.dataset.providerType ?? '';
		if (action === 'selectProviderType' || action === 'openProviderAdd' || action === 'cancelProviderAdd') {
			if (action === 'selectProviderType') {
				addingProviders.add(providerType);
			} else if (action === 'openProviderAdd') {
				providerAddOpen.add(providerType);
			} else {
				addingProviders.delete(providerType);
				providerAddOpen.delete(providerType);
				providerAddKeys.delete(providerType);
				providerLabels.delete(providerType);
				if (providerTypes.find(type => type.type === providerType)?.adding?.step === 'failed') {
					transport.send({ type: 'dismissProviderAdd', providerType });
				}
			}
			localProviderNotice = undefined;
			draw();
			if (action !== 'cancelProviderAdd') {
				focusField(`input[data-provider-add="label"][data-provider-type="${providerType}"]`);
			}
			return;
		}
		if (action === 'toggleProviderSettings') {
			if (!providerSettings.delete(providerType)) {
				providerSettings.add(providerType);
			}
			draw();
			return;
		}
		if (action === 'refreshProviderTypeModels') {
			for (const provider of providers ?? []) {
				if (provider.type === providerType) {
					transport.send({ type: 'refreshProviderModels', providerId: provider.id });
				}
			}
			return;
		}
		if (action === 'addProvider') {
			addProvider(providerType);
			return;
		}
		if (target.dataset.provider !== undefined && providerClick(action, target.dataset.provider, Number(target.dataset.index), target.dataset.alias)) {
			return;
		}
		if (action === 'showSettings') {
			openSettings(settingsAt);
			return;
		}
		if (action === 'showSettingsAt') {
			const position = target.dataset.position;
			openSettings(position === 'agentHost' || position === 'server' ? position : 'chat');
			return;
		}
		// The attention line's Review for new apps.
		if (action === 'showAgentHost') {
			openSettings('agentHost');
			return;
		}
		if (action === 'showAgents' || action === 'showUsage' || action === 'showDocs') {
			const views: Record<string, PageView> = { showAgents: 'agents', showUsage: 'usage', showDocs: 'docs' };
			view = views[action];
			draw();
			return;
		}
		if (action === 'toggleToolNames') {
			const key = target.dataset.key;
			if (key && !openToolRows.delete(key)) {
				openToolRows.add(key);
			}
			draw();
			return;
		}
		if (action === 'setToolGroup' || action === 'setHubGroup' || action === 'setToolApp' || action === 'rescanApps') {
			const { account, group, app, on } = target.dataset;
			if (!account) {
				return;
			}
			if (action === 'setToolGroup' && group) {
				transport.send({ type: 'setToolGroup', accountId: account, groupId: group, on: on === 'true' });
			} else if (action === 'setHubGroup' && group) {
				transport.send({ type: 'setHubGroup', accountId: account, groupId: group, on: on === 'true' });
			} else if (action === 'setToolApp' && app) {
				transport.send({ type: 'setToolApp', accountId: account, appId: app, on: on === 'true' });
			} else if (action === 'rescanApps') {
				transport.send({ type: 'rescanApps', accountId: account });
			}
			return;
		}
		if (action === 'showCard') {
			showCard(target.dataset.target ?? '');
			return;
		}
		if (action === 'saveServerPort') {
			saveServerPort();
			return;
		}
		if (action === 'restartServer') {
			transport.send({ type: 'restartServer' });
			return;
		}
		if (action === 'startServer') {
			transport.send({ type: 'startServer' });
			starting = true;
			draw();
			return;
		}
		if (action === 'setUsageRange') {
			usageRange = (target.dataset.range as UsageRange | undefined) ?? '30';
			draw();
			return;
		}
		if (action === 'setRetentionDays') {
			const input = root.querySelector?.('input[data-retention]') as HTMLInputElement | null | undefined;
			const days = Number(input?.value);
			if (Number.isFinite(days)) {
				transport.send({ type: 'setRetentionDays', days });
			}
			return;
		}
		if (action === 'refreshModels') {
			transport.send({ type: 'refreshModels' });
			return;
		}
		if (action === 'copyModelId') {
			copyModelId(target);
			return;
		}
		if (action === 'editNames') {
			editing = agentId;
			draw();
			return;
		}
		if (action === 'saveNames') {
			saveNames();
			return;
		}
		if (action === 'cancelNames') {
			stopEditing();
			return;
		}
		if (action === 'submitSignInCode') {
			submitSignInCode(agentId);
			return;
		}
		if (action === 'addAccount') {
			addAccount(agentId);
			return;
		}
		if (action === 'openAddAccount') {
			view = 'agents';
			addOpen.add(agentId);
			draw();
			focusField(`input[data-account-name][data-agent="${agentId}"]`);
			return;
		}
		if (action === 'closeAddAccount' || action === 'cancelAddAccount') {
			closeAddAccount(agentId);
			if (action === 'cancelAddAccount') {
				transport.send({ type: 'cancelAddAccount', agentId });
			}
			draw();
			return;
		}
		if (action === 'openRenameAccount') {
			renameOpen.add(agentId);
			renameDrafts.delete(agentId);
			pendingRenames.delete(agentId);
			draw();
			focusField(`input[data-rename-name][data-agent="${agentId}"]`);
			return;
		}
		if (action === 'cancelRenameAccount') {
			closeRename(agentId);
			draw();
			return;
		}
		if (action === 'saveRenameAccount') {
			saveRenameAccount(agentId);
			return;
		}
		if (action === 'removeAccountAlias') {
			if (target.dataset.alias) {
				transport.send({ type: 'removeAccountAlias', agentId, alias: target.dataset.alias });
			}
			return;
		}
		if (action === 'removeAccount' || action === 'cancelRemoveAccount') {
			if (action === 'removeAccount') {
				confirmRemove.add(agentId);
			} else {
				confirmRemove.delete(agentId);
			}
			draw();
			return;
		}
		if (action === 'confirmRemoveAccount') {
			confirmRemove.delete(agentId);
			transport.send({ type: 'removeAccount', agentId });
			draw();
			return;
		}
		if (action === 'install' || action === 'uninstall' || action === 'signIn' || action === 'refreshUsage' || action === 'copySignInUrl' || action === 'openSignInUrl' || action === 'addAgent' || action === 'removeAgent') {
			transport.send({ type: action, agentId });
		}
	});

	root.addEventListener('input', event => {
		const target = event.target as HTMLInputElement;
		const providerField = target.dataset?.providerField;
		const providerId = target.dataset?.provider ?? '';
		const providerType = target.dataset?.providerType ?? '';
		if (target.dataset?.renameName !== undefined) {
			const agent = target.dataset.agent;
			if (agent) {
				renameDrafts.set(agent, target.value);
				showNameCheck(target, `rename:${agent}`, renameCheckOf(agent, target.value), `[data-action="saveRenameAccount"][data-agent="${agent}"]`, false);
			} else if (providerId) {
				providerRenameDrafts.set(providerId, target.value);
				showNameCheck(target, `rename:${providerId}`, providerRenameCheckOf(providerId, target.value), `[data-action="saveRenameProvider"][data-provider="${providerId}"]`, false);
			}
			return;
		}
		if (target.dataset?.providerAdd === 'label') {
			providerLabels.set(providerType, target.value);
			showNameCheck(target, `provider:${providerType}`, providerCheckOf(providerType, target.value),
				`[data-action="addProvider"][data-provider-type="${providerType}"]`, pendingProviderAdds.has(providerType));
		} else if (target.dataset?.providerAdd === 'key') {
			providerAddKeys.set(providerType, target.value);
		} else if (providerField === 'key') {
			providerKeyDrafts.set(providerId, target.value);
		} else if (providerField === 'baseUrl') {
			urlDrafts.set(providerId, target.value);
		} else if (providerField === 'headerName' || providerField === 'headerValue') {
			const row = headerRowsOf(providerId)[Number(target.dataset.index)];
			if (row) {
				row[providerField === 'headerName' ? 0 : 1] = target.value;
			}
		}
		if (target.dataset?.codeInput && target.dataset.agent) {
			codeDrafts.set(target.dataset.agent, target.value);
		}
		if (target.dataset?.accountName !== undefined && target.dataset.agent) {
			const typeId = target.dataset.agent;
			nameDrafts.set(typeId, target.value);
			const type = agents.find(agent => agent.id === typeId);
			showNameCheck(target, `agent:${typeId}`, agentCheckOf(typeId, target.value),
				`[data-action="addAccount"][data-agent="${typeId}"]`, type !== undefined && accountDisabled(type) !== '');
		}
		if (target.dataset?.serverPort !== undefined) {
			draftPort = target.value;
		}
	});

	root.addEventListener('change', event => {
		const target = event.target as HTMLInputElement | HTMLSelectElement;
		if (target.dataset.renameName !== undefined) {
			return;
		}
		if (target.dataset.action === 'setProviderTypeEnabled' && target instanceof HTMLInputElement) {
			for (const provider of providers ?? []) {
				if (provider.type === target.dataset.providerType) {
					transport.send({ type: 'setProviderEnabled', providerId: provider.id, enabled: target.checked });
				}
			}
			return;
		}
		if (target.dataset.provider !== undefined) {
			if (target.dataset.action === 'setProviderEnabled' && target instanceof HTMLInputElement) {
				transport.send({ type: 'setProviderEnabled', providerId: target.dataset.provider, enabled: target.checked });
			}
			return;
		}
		if (target.dataset.providerAdd !== undefined) {
			return;
		}
		if (target.dataset.codeInput || target.dataset.accountName !== undefined) {
			return;
		}
		if (target.dataset.models) {
			return;
		}
		if (target.dataset.global && target.dataset.key) {
			transport.send({ type: 'setGlobalSetting', key: target.dataset.key, value: readSettingValue(target) });
			return;
		}
		const agentId = target.dataset.agent;
		if (!agentId) {
			return;
		}
		if (target.dataset.action === 'setEnabled' && target instanceof HTMLInputElement) {
			transport.send({ type: 'setEnabled', agentId, enabled: target.checked });
			return;
		}
		if (target.dataset.action === 'setAccountsEnabled' && target instanceof HTMLInputElement) {
			transport.send({ type: 'setAccountsEnabled', agentId, enabled: target.checked });
			return;
		}
		const key = target.dataset.key;
		if (key) {
			transport.send({ type: 'setSetting', agentId, key, value: readSettingValue(target) });
		}
	});

	// Enter saves the names being edited and Escape drops them.
	root.addEventListener('keydown', event => {
		const { key, target } = event as KeyboardEvent;
		const field = (target as HTMLElement).dataset;
		if (field?.renameName !== undefined) {
			const owner = field.agent ?? field.provider;
			if (owner && key === 'Enter') {
				if (field.agent) {
					saveRenameAccount(owner);
				} else {
					saveRenameProvider(owner);
				}
			} else if (owner && key === 'Escape') {
				if (field.agent) {
					closeRename(owner);
				} else {
					closeProviderRename(owner);
				}
				draw();
			}
			return;
		}
		if (field?.providerAdd !== undefined) {
			if (key === 'Enter') {
				addProvider(field.providerType ?? '');
			}
			return;
		}
		if (field?.providerField === 'key' && field.provider) {
			if (key === 'Enter') {
				replaceProviderKey(field.provider);
			} else if (key === 'Escape') {
				providerKeyEntry.delete(field.provider);
				providerKeyDrafts.delete(field.provider);
				draw();
			}
			return;
		}
		const codeAgent = (target as HTMLElement).dataset?.codeInput ? (target as HTMLElement).dataset.agent : undefined;
		if (codeAgent) {
			if (key === 'Enter') {
				submitSignInCode(codeAgent);
			}
			return;
		}
		const nameAgent = (target as HTMLElement).dataset?.accountName !== undefined ? (target as HTMLElement).dataset.agent : undefined;
		if (nameAgent) {
			if (key === 'Enter') {
				addAccount(nameAgent);
			}
			return;
		}
		if ((target as HTMLElement).dataset?.serverPort !== undefined) {
			if (key === 'Enter') {
				saveServerPort();
			}
			return;
		}
		if (!(target as HTMLElement).dataset?.models) {
			return;
		}
		if (key === 'Enter') {
			saveNames();
		} else if (key === 'Escape') {
			stopEditing();
		}
	});

	transport.onState(state => {
		agents = state.agents;
		for (const [typeId, name] of pendingAdds) {
			const type = agents.find(agent => agent.id === typeId);
			const added = agents.some(agent => (agent.id === typeId || agent.accountOf === typeId) && agent.added && agent.accountName?.trim().toLowerCase() === name);
			// A refused or failed attempt keeps the panel and its name, so the next try is one click.
			if (added && !type?.adding) {
				closeAddAccount(typeId);
			}
		}
		for (const [id, name] of pendingRenames) {
			const entry = agents.find(agent => agent.id === id);
			if (!entry || sameName(entry.accountName ?? '', name)) {
				closeRename(id);
			} else if (entry.error) {
				// A refused name keeps the panel and its draft.
				pendingRenames.delete(id);
			}
		}
		const previousProviderIds = new Set(providers?.map(provider => provider.id));
		providers = state.providers;
		providerTypes = state.providerTypes ?? [];
		providerNotice = state.providerNotice;
		localProviderNotice = undefined;
		for (const [type, label] of pendingProviderAdds) {
			if (providers?.some(provider => !previousProviderIds.has(provider.id) && provider.type === type && provider.label.trim().toLowerCase() === label)) {
				pendingProviderAdds.delete(type);
				addingProviders.delete(type);
				providerAddOpen.delete(type);
				providerLabels.delete(type);
			} else if (providerNotice || providerTypes.find(item => item.type === type)?.adding?.step === 'failed') {
				pendingProviderAdds.delete(type);
			}
		}
		for (const provider of providers ?? []) {
			addingProviders.delete(provider.type);
		}
		for (const [id, label] of pendingProviderRenames) {
			const provider = providers?.find(item => item.id === id);
			if (!provider || sameName(provider.label, label)) {
				closeProviderRename(id);
			} else if (provider.error) {
				pendingProviderRenames.delete(id);
			}
		}
		globalSettings = state.globalSettings ?? [];
		models = state.models;
		usage = state.usage;
		server = state.server;
		agentHost = state.agentHost;
		notice = state.notice;
		refreshing = state.refreshing === true;
		linkError = state.linkError;
		starting = state.starting === true;
		draw();
	});

	transport.send({ type: 'ready' });
}
