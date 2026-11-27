/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { UsageWindow } from '../core/adapter';
import { formatTokens } from './chart';
import { escapeHtml } from './html';
import type { AttentionItem } from './attention';
import { SERVER_COMMAND } from './serverCommand';
import type { AgentCardState, ModelsView, ProviderCardState, ProviderTypeView, ServerView, SettingView, UsageHistoryView, UsagePoint } from './messages';
import { renderAreaChart, renderChartLegend } from './chart';

export { escapeHtml };


function clampPercent(value: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}
	return Math.min(100, Math.max(0, Math.round(value)));
}

function renderInfo(label: string, description: string): string {
	return `<details class="setting-info"><summary aria-label="About ${escapeHtml(label)}">ⓘ</summary><span class="setting-help">${escapeHtml(description)}</span></details>`;
}

/** An undefined `agentId` renders a setting that applies to every agent. */
function renderSetting(agentId: string | undefined, setting: SettingView): string {
	const owner = agentId === undefined ? 'data-global="true"' : `data-agent="${escapeHtml(agentId)}"`;
	const attributes = `${owner} data-key="${escapeHtml(setting.key)}" data-type="${setting.type}" title="${escapeHtml(setting.description)}"`;
	const optionsHelp = (setting.options ?? []).map((option, index) => setting.optionDescriptions?.[index] ? `${option}: ${setting.optionDescriptions[index]}` : '').filter(Boolean).join(' ');
	const info = renderInfo(setting.label, [setting.description, optionsHelp].filter(Boolean).join(' '));
	const label = `<span class="setting-label">${escapeHtml(setting.label)}</span>`;

	if (setting.type === 'boolean') {
		const checked = setting.value === true ? ' checked' : '';
		return `<div class="setting setting-checkbox"><label><input type="checkbox" ${attributes}${checked}> ${label}</label>${info}</div>`;
	}

	if (setting.type === 'enum') {
		const options = setting.options ?? [];
		const optionDescriptions = setting.optionDescriptions ?? [];
		const items = options.map((option, index) => {
			const selected = option === setting.value ? ' selected' : '';
			const description = optionDescriptions[index] ? ` title="${escapeHtml(optionDescriptions[index])}"` : '';
			return `<option value="${escapeHtml(option)}"${description}${selected}>${escapeHtml(option)}</option>`;
		}).join('');
		return `<div class="setting"><div class="setting-heading">${label}${info}</div><select aria-label="${escapeHtml(setting.label)}" ${attributes}>${items}</select></div>`;
	}

	if (setting.type === 'number') {
		return `<div class="setting"><div class="setting-heading">${label}${info}</div><input aria-label="${escapeHtml(setting.label)}" type="number" ${attributes} value="${escapeHtml(String(setting.value))}"></div>`;
	}

	const text = Array.isArray(setting.value) ? setting.value.join(', ') : String(setting.value);
	return `<div class="setting"><div class="setting-heading">${label}${info}</div><input aria-label="${escapeHtml(setting.label)}" type="text" ${attributes} value="${escapeHtml(text)}"></div>`;
}

function renderWindow(window: UsageWindow): string {
	const percent = clampPercent(window.usedPercent);
	const resets = window.resets ? `<span class="resets">resets ${escapeHtml(window.resets)}</span>` : '';
	const description = window.label === 'Cumulative cache hit rate'
		? 'The token-weighted cache hit rate since this window opened, background requests included; subagent and compaction calls excluded.'
		: window.label === 'Last chat turn cache hit rate'
			? 'Cache hit rate over the last completed chat turn.'
			: window.label === 'Last background request cache hit rate'
				? 'Cache hit rate over the last completed background request.'
				: window.label === 'Last model call cache hit rate'
					? 'Cache hit rate of the latest model call.'
					: 'Share of this usage allowance used, as reported by the agent.';
	return `<div class="usage-window">`
		+ `<div class="usage-head"><span>${escapeHtml(window.label)} ${renderInfo(window.label, description)}</span><span>${percent}%</span></div>`
		+ `<div class="bar"><div class="bar-fill" style="width:${percent}%"></div></div>`
		+ resets
		+ `</div>`;
}

function renderCacheMisses(misses: NonNullable<AgentCardState['usage']['cacheMisses']>): string {
	const description = 'Calls that paid full price instead of reading the cache. Unexpected: lost mid-chat, worth checking. After idle: expired after 5 unused minutes, which is normal.';
	const unexpected = `${misses.unexpected} unexpected (${formatTokens(misses.lostTokens)} tokens)`;
	const idle = `${misses.expired} after idle (${formatTokens(misses.expiredLostTokens)} tokens)`;
	return `<div class="usage-window">`
		+ `<div class="usage-head"><span>Cache misses ${renderInfo('Cache misses', description)}</span><span>${misses.unexpected + misses.expired}</span></div>`
		+ `<span class="resets">${escapeHtml(`${unexpected} · ${idle}`)}</span>`
		+ `</div>`;
}

function renderUsage(agent: AgentCardState): string {
	const usage = agent.usage;
	const parts: string[] = [];
	if (usage.status === 'unsupported') {
		parts.push('<div class="note">Usage is not supported for this agent.</div>');
	}
	for (const window of usage.windows) {
		parts.push(renderWindow(window));
	}
	if (usage.cacheMisses) {
		parts.push(renderCacheMisses(usage.cacheMisses));
	}
	if (usage.status === 'loading') {
		parts.push('<div class="note">Loading usage...</div>');
	}
	if (usage.note) {
		parts.push(`<div class="note">${escapeHtml(usage.note)}</div>`);
	}
	if (usage.error) {
		parts.push(`<div class="error">${escapeHtml(usage.error)}</div>`);
	}

	const refresh = usage.status === 'unsupported' ? '' : `<button class="link" data-action="refreshUsage" data-agent="${escapeHtml(agent.id)}">Refresh usage</button>`;
	return `<div class="usage">${parts.join('')}${refresh}</div>`;
}

function renderInstall(agent: AgentCardState): string {
	const id = escapeHtml(agent.id);
	if (agent.install === 'installed') {
		return '<span class="badge">Installed</span>';
	}
	if (agent.install === 'installing') {
		const value = agent.installPercent === undefined ? '' : ` value="${Math.round(agent.installPercent)}" max="100"`;
		return `<span>${escapeHtml(agent.busy ?? 'Installing...')}</span><progress aria-label="Installing agent"${value}></progress>`;
	}
	return `<button data-action="install" data-agent="${id}">Install</button>`;
}

function renderAccount(agent: AgentCardState): string {
	const id = escapeHtml(agent.id);
	const disabled = agent.install !== 'installed' || agent.busy ? ' disabled' : '';
	const keyButton = agent.apiKey
		? `<button class="secondary" data-action="showApiKey" data-agent="${id}"${disabled}>${agent.hasSavedKey ? 'Replace API key' : 'Use API key'}</button>`
		: '';
	if (agent.hasSavedKey) {
		return `<span class="badge">API key saved</span>${keyButton}<button class="secondary" data-action="signOut" data-agent="${id}"${disabled}>Remove API key</button>`;
	}
	if (agent.signedIn === 'yes') {
		return `<span class="badge">Signed in</span>${keyButton}`;
	}
	if (agent.signedIn === 'unknown') {
		return `<span>Account status unknown</span><button data-action="signIn" data-agent="${id}"${disabled}>Manage sign-in</button>${keyButton}`;
	}
	return `<button data-action="signIn" data-agent="${id}"${disabled}>Sign in</button>${keyButton}`;
}

/** The field an API key is typed into; the page keeps what was typed across redraws. */
function renderKeyEntry(agent: AgentCardState): string {
	if (!agent.apiKey) {
		return '';
	}
	const id = escapeHtml(agent.id);
	const label = escapeHtml(agent.apiKey.label);
	const placeholder = agent.apiKey.keyPrefix ? ` placeholder="${escapeHtml(agent.apiKey.keyPrefix)}..."` : '';
	return `<div class="key-entry"><input type="password" aria-label="${label}" data-key-input="true" data-agent="${id}" autocomplete="off" spellcheck="false"${placeholder}>`
		+ `<div class="actions"><button data-action="saveApiKey" data-agent="${id}">Save</button><button class="secondary" data-action="cancelApiKey" data-agent="${id}">Cancel</button></div></div>`;
}

function renderSettingsPanel(agent: AgentCardState): string {
	const settings = agent.settings.map(setting => renderSetting(agent.id, setting)).join('');
	const disabled = agent.busy ? ' disabled' : '';
	const uninstall = agent.removable && agent.install === 'installed'
		? `<button class="secondary uninstall" data-action="uninstall" data-agent="${escapeHtml(agent.id)}"${disabled}>Uninstall agent</button>`
		: '';
	return `<div class="settings">${settings}${uninstall}</div>`;
}

/** What an operation on an entry shows under it: its busy text, the sign-in page it waits for, and its error. */
function renderStatus(agent: AgentCardState, showError = true): string {
	const id = escapeHtml(agent.id);
	const busy = agent.busy ? `<div class="note">${escapeHtml(agent.busy)}</div>` : '';
	const error = showError && agent.error ? `<div class="error">${escapeHtml(agent.error)}</div>` : '';
	const signInUrl = agent.signInUrl
		? `<div class="note">${escapeHtml(agent.signInUrl.message)}</div>`
			+ `<div class="note">Browser did not open? Paste this URL into any browser:</div>`
			+ `<div class="sign-in-url">${escapeHtml(agent.signInUrl.url)}</div>`
			+ `<div class="actions"><button data-action="copySignInUrl" data-agent="${id}">Copy URL</button>`
			+ `<button class="secondary" data-action="openSignInUrl" data-agent="${id}">Open in browser</button></div>`
			+ (agent.signInUrl.codeEntry
				? `<div class="key-entry"><input type="text" aria-label="Sign-in code" placeholder="Paste the code here" data-code-input="true" data-agent="${id}" autocomplete="off" spellcheck="false">`
				+ `<div class="actions"><button data-action="submitSignInCode" data-agent="${id}">Submit code</button></div></div>`
				: '')
		: '';
	return busy + signInUrl + error;
}

function renderGear(agent: AgentCardState, settingsOpen: boolean): string {
	return `<button class="icon-button" data-action="toggleSettings" data-agent="${escapeHtml(agent.id)}" aria-label="Settings for ${escapeHtml(agent.displayName)}" aria-expanded="${settingsOpen}" title="Settings">⚙</button>`;
}

function renderCard(agent: AgentCardState, settingsOpen: boolean, keyOpen: boolean): string {
	const id = escapeHtml(agent.id);
	const checked = agent.enabled ? ' checked' : '';

	return `<section class="card" data-agent="${id}" tabindex="-1">`
		+ `<div class="card-head"><h2>${escapeHtml(agent.displayName)}</h2>`
		+ `<div class="card-controls"><label class="toggle"><input type="checkbox" data-action="setEnabled" data-agent="${id}"${checked}> Enabled</label>${renderGear(agent, settingsOpen)}</div></div>`
		+ `<div class="actions">${renderInstall(agent)}${renderAccount(agent)}</div>`
		+ (keyOpen ? renderKeyEntry(agent) : '')
		+ renderStatus(agent)
		+ renderUsage(agent)
		+ (settingsOpen ? renderSettingsPanel(agent) : '')
		+ `</section>`;
}

/** The page-local state of the account controls, which a redraw must not lose. */
export interface AccountUi {
	/** Account ids whose Remove account button was pressed once and now asks for confirmation. */
	readonly confirmRemove?: ReadonlySet<string>;
	/** The name typed in each agent's add-account field, by type id. */
	readonly nameDrafts?: ReadonlyMap<string, string>;
}

/** More extra accounts than this earns the note about the processes each one runs. */
const ACCOUNT_NOTE_THRESHOLD = 10;

function entryName(entry: AgentCardState): string {
	return entry.accountName ?? 'Default';
}

function renderAccountSettingsPanel(type: AgentCardState, accounts: AgentCardState[], ui: AccountUi): string {
	const id = escapeHtml(type.id);
	const disabled = type.busy ? ' disabled' : '';
	const shared = type.settings.filter(setting => !setting.perAccount).map(setting => renderSetting(type.id, setting)).join('');
	const perAccount = [type, ...accounts].map(entry => {
		const settings = entry.settings.filter(setting => setting.perAccount).map(setting => renderSetting(entry.id, setting)).join('');
		const entryId = escapeHtml(entry.id);
		let remove = '';
		if (entry.accountName !== undefined) {
			remove = ui.confirmRemove?.has(entry.id)
				? `<div class="note">Remove ${escapeHtml(entry.accountName)} ? Its sign-in, API key and saved chats are deleted.</div>`
					+ `<div class="actions"><button class="secondary" data-action="confirmRemoveAccount" data-agent="${entryId}"${disabled}>Yes, remove</button>`
					+ `<button class="secondary" data-action="cancelRemoveAccount" data-agent="${entryId}">Keep</button></div>`
				: `<button class="secondary" data-action="removeAccount" data-agent="${entryId}"${disabled}>Remove account</button>`;
		}
		return `<div class="account-settings"><div class="account-name">${escapeHtml(entryName(entry))}</div>${settings}${remove}</div>`;
	}).join('');
	const uninstall = type.removable && type.install === 'installed'
		? `<button class="secondary uninstall" data-action="uninstall" data-agent="${id}"${disabled}>Uninstall agent</button>`
		: '';
	const draft = ui.nameDrafts?.get(type.id) ?? '';
	const nameInputId = `new-account-name-${id}`;
	const add = `<div class="setting"><div class="setting-heading"><label class="setting-label" for="${nameInputId}">Account name</label></div>`
		+ `<div class="add-account"><input id="${nameInputId}" type="text" data-account-name="true" data-agent="${id}" maxlength="20" autocomplete="off" spellcheck="false" value="${escapeHtml(draft)}">`
		+ `<button data-action="addAccount" data-agent="${id}"${disabled}>Add</button></div></div>`;
	const crowded = accounts.length > ACCOUNT_NOTE_THRESHOLD
		? '<div class="note">Each account runs its own processes, so many accounts use more memory.</div>'
		: '';
	return `<div class="settings">${shared}<h3 class="per-account">Per account</h3>${perAccount}${add}${crowded}${uninstall}</div>`;
}

/** One card for an agent that has accounts: a row for Default and one for each extra account. */
function renderAccountCard(type: AgentCardState, accounts: AgentCardState[], settingsOpen: boolean, keyEntry: ReadonlySet<string>, ui: AccountUi): string {
	const id = escapeHtml(type.id);
	const rows = [type, ...accounts].map(entry => {
		const entryId = escapeHtml(entry.id);
		return `<div class="account-row" data-account="${entryId}" tabindex="-1">`
			+ `<div class="account-head"><span class="account-name">${escapeHtml(entryName(entry))}</span>`
			+ `<label class="toggle"><input type="checkbox" data-action="setEnabled" data-agent="${entryId}"${entry.enabled ? ' checked' : ''}> Enabled</label></div>`
			+ `<div class="actions">${renderAccount(entry)}</div>`
			+ (keyEntry.has(entry.id) ? renderKeyEntry(entry) : '')
			+ renderStatus(entry, entry.accountOf !== undefined)
			+ renderUsage(entry)
			+ `</div>`;
	}).join('');
	// The type entry's error comes from adding or removing an account, so it belongs to the card, not to the Default row.
	const cardError = type.error ? `<div class="error">${escapeHtml(type.error)}</div>` : '';
	return `<section class="card" data-agent="${id}" tabindex="-1">`
		+ `<div class="card-head"><h2>${escapeHtml(type.displayName)}</h2>`
		+ `<div class="card-controls"><label class="toggle"><input type="checkbox" data-action="setAccountsEnabled" data-agent="${id}"${type.accountsEnabled ? ' checked' : ''}> Enabled</label>${renderGear(type, settingsOpen)}</div></div>`
		+ `<div class="actions">${renderInstall(type)}</div>`
		+ cardError
		+ rows
		+ (settingsOpen ? renderAccountSettingsPanel(type, accounts, ui) : '')
		+ `</section>`;
}

/** The views of the page; a tab is drawn only for the ones the host can fill. */
export type PageView = 'agents' | 'models' | 'usage' | 'docs' | 'server';

/** Which views this page can show: renaming models needs a Models surface, the chart a usage history, the port a server that describes itself. */
export interface PageViews {
	readonly models: boolean;
	readonly usage: boolean;
	readonly server?: boolean;
}

export function renderNav(view: PageView, available: PageViews = { models: true, usage: false }): string {
	const actions: Record<PageView, string> = { agents: 'showAgents', models: 'showModels', usage: 'showUsage', docs: 'showDocs', server: 'showServer' };
	const tab = (target: PageView, label: string): string =>
		`<button data-action="${actions[target]}"${view === target ? ' aria-current="page"' : ''}>${label}</button>`;
	const tabs = [
		tab('agents', 'Agents'),
		...(available.models ? [tab('models', 'Models')] : []),
		...(available.usage ? [tab('usage', 'Usage')] : []),
		tab('docs', 'Docs'),
		...(available.server ? [tab('server', 'Server settings')] : []),
	];
	return `<nav class="tabs" aria-label="Views">${tabs.join('')}</nav>`;
}

/**
 * The status at the right of the top bar: where the server answers, with the page's own address and token as a
 * link, and a dot that is green while the server is there. A server that is not there has nothing to open.
 */
export function renderServerHeader(server: ServerView): string {
	const address = `127.0.0.1:${server.port}`;
	if (!server.alive) {
		return `<div class="status"><span class="dot signal" role="img" aria-label="Server not reachable"></span><b>Not reachable</b><span class="mono">${escapeHtml(address)}</span></div>`;
	}
	return `<div class="status"><span class="dot ok" role="img" aria-label="Server running"></span><b>Running</b>`
		+ `<a class="mono" href="${escapeHtml(server.url)}" target="_blank" rel="noopener" title="Open the dashboard in your browser">${escapeHtml(address)}</a></div>`;
}

const SERVER_DOWN_STATUS = `<div class="status"><span class="dot signal" role="img" aria-label="Server not running"></span><b>Not running</b></div>`;

/**
 * The top bar: the brand, the tabs and the server status. A page with no server shows the brand and a status
 * that says so, and no tabs, since there is nothing to switch between.
 */
export function renderTopBar(view: PageView, available: PageViews, server: ServerView | undefined, down: boolean): string {
	const brand = '<div class="brand">ACP Hub</div>';
	if (down) {
		return `<header class="topbar">${brand}${SERVER_DOWN_STATUS}</header>`;
	}
	return `<header class="topbar">${brand}${renderNav(view, available)}${server ? renderServerHeader(server) : ''}</header>`;
}

/** The line under the top bar: the one thing that needs the user, with its button, or a quiet all-clear. */
export function renderAttention(item: AttentionItem | undefined): string {
	if (!item) {
		return '<div class="attention quiet"><span class="dot ok"></span><span>All agents ready</span></div>';
	}
	const id = escapeHtml(item.targetId);
	const button = item.kind === 'signIn'
		? `<button class="btn signal" data-action="signIn" data-agent="${id}">Sign in</button>`
		: `<button class="btn signal" data-action="showCard" data-target="${id}">Show</button>`;
	return `<div class="attention"><span class="dot signal"></span><span><b>${escapeHtml(item.text)}</b></span>${button}</div>`;
}

/**
 * The page when the host reaches no server at all: what the page would be worth
 * without one, the button that starts it, and the two things a user can do when
 * that button is not what they want.
 */
export function renderServerDown(reason: string, starting = false): string {
	return renderTopBar('agents', { models: false, usage: false }, undefined, true)
		+ `<main><div class="server-down-help">`
		+ `<button data-action="startServer"${starting ? ' disabled' : ''}>${starting ? 'Starting…' : 'Start server'}</button>`
		+ `<div class="note">${escapeHtml(reason)}</div>`
		+ `<div class="note">Or run it yourself: paste this in a terminal.</div>`
		+ `<pre><code>${escapeHtml(SERVER_COMMAND)}</code></pre>`
		+ `<div class="note">Or set <code>acpHub.server.autoStart</code> to on, and a window starts it for you.</div>`
		+ `</div></main>`;
}
/** The Server settings view: the port, which applies after a restart, and the restart itself. */
export function renderServerSettings(server: ServerView, draftPort: string | undefined, error?: string): string {
	const locked = server.portFromEnv ? ' disabled' : '';
	const value = draftPort ?? String(server.savedPort);
	const pending = server.savedPort !== server.port
		? `<div class="note">Running on ${server.port}; ${server.savedPort} is used after a restart.</div>`
		: '';
	const fromEnv = server.portFromEnv ? '<div class="note">The port is set by ACP_HUB_PORT, so a saved port is ignored.</div>' : '';
	const port = `<div class="setting"><div class="setting-heading"><span class="setting-label">Port</span>`
		+ `${renderInfo('Port', 'Port the server listens on (127.0.0.1 only). A new port applies at the next start.')}</div>`
		+ `<div class="actions"><input aria-label="Port" type="number" min="1" max="65535" data-server-port="true" value="${escapeHtml(value)}"${locked}>`
		+ `<button data-action="saveServerPort"${locked}>Save</button></div>`
		+ (error ? `<div class="error">${escapeHtml(error)}</div>` : '')
		+ `</div>`;
	const restart = `<div class="actions"><button class="secondary" data-action="restartServer">Restart server</button></div>`
		+ '<div class="note">Restarting stops the server and ends any existing sessions.</div>';
	const sync = '<div class="note">After a port change, run ACP Hub: Sync Models and restart the Copilot CLI so its providers.json points at the new address.</div>';
	return `<div class="server-settings">${port}${pending}${fromEnv}${restart}${sync}</div>`;
}

/** The range of the chart, and the agents and workspaces it leaves in; an empty set means every one. */
export type UsageRange = 'today' | '7' | '30' | 'all';

export interface UsageSelection {
	readonly range: UsageRange;
	readonly agents: ReadonlySet<string>;
	readonly workspaces: ReadonlySet<string>;
}

const USAGE_RANGES: ReadonlyArray<{ readonly value: UsageRange; readonly label: string; readonly days: number }> = [
	{ value: 'today', label: 'Today', days: 1 },
	{ value: '7', label: '7 days', days: 7 },
	{ value: '30', label: '30 days', days: 30 },
	{ value: 'all', label: 'All', days: 0 },
];

/**
 * The points of the last `days` days. The list holds one point per day, workspace
 * and agent, so a slice by count would cut a range short; the days themselves decide.
 */
function withinDays(points: readonly UsagePoint[], days: number): UsagePoint[] {
	const dates = [...new Set(points.map(point => point.d))].sort();
	const kept = new Set(dates.slice(-Math.max(1, days)));
	return points.filter(point => kept.has(point.d));
}

/**
 * The Usage view: what the turns spent over time, in the four token kinds, with
 * the agents and workspaces left in by hand, and the retention that decides how
 * much history there is at all.
 */
export function renderUsageView(view: UsageHistoryView, selection: UsageSelection): string {
	const retention = `<div class="setting usage-retention"><div class="setting-heading">`
		+ `<span class="setting-label">Keep history for</span>${renderInfo('Keep history for', 'Days of token usage kept. Lowering it permanently deletes older days.')}</div>`
		+ `<div class="actions"><input aria-label="Keep history for" type="number" data-retention="true" min="1" max="365" value="${view.retentionDays}">`
		+ `<button data-action="setRetentionDays">Save</button></div></div>`;

	if (view.empty) {
		return `<div class="usage-view">${retention}`
			+ '<div class="note">Recording starts now; usage before this update was never stored.</div></div>';
	}

	const ranges = USAGE_RANGES.filter(range => range.value !== 'all' || view.retentionDays > 30)
		.map(range => `<button class="${selection.range === range.value ? '' : 'secondary'}" data-action="setUsageRange" data-range="${range.value}" aria-pressed="${selection.range === range.value}">${range.label}</button>`)
		.join('');

	const chosen = (id: string, set: ReadonlySet<string>): boolean => set.size === 0 || set.has(id);
	// A selection can outlive the workspace or agent it names, by a fold, a prune or a day leaving the window.
	// One that no longer exists stops restricting the chart, rather than emptying it with no box left to clear.
	const pick = (ids: readonly string[], selected: ReadonlySet<string>): ReadonlySet<string> => {
		const known = new Set(ids);
		return new Set([...selected].filter(id => known.has(id)));
	};
	const selectedAgents = pick(view.agents.map(agent => agent.id), selection.agents);
	const selectedWorkspaces = pick(view.workspaces.map(workspace => workspace.id), selection.workspaces);
	const box = (attributes: string, label: string, checked: boolean): string =>
		`<label class="usage-filter"><input type="checkbox" ${attributes}${checked ? ' checked' : ''}> ${escapeHtml(label)}</label>`;

	const agents = view.agents
		.map(agent => box(`data-agent-filter="${escapeHtml(agent.id)}"`, agent.name, selectedAgents.has(agent.id)))
		.join('');
	const workspaces = view.workspaces
		.map(workspace => box(`data-workspace-filter="${escapeHtml(workspace.id)}"`, workspace.name, selectedWorkspaces.has(workspace.id)))
		.join('');

	const chosenAgent = (point: { a: number }): string => view.agents[point.a]?.id ?? '';
	const chosenWorkspace = (point: { w: number }): string => view.workspaces[point.w]?.id ?? '';

	const range = USAGE_RANGES.find(item => item.value === selection.range) ?? USAGE_RANGES[2]!;
	const source = selection.range === 'today' ? view.today
		: selection.range === 'all' ? view.weeks
			: withinDays(view.days, range.days);

	const sums = new Map<string, { label: string; values: [number, number, number, number] }>();
	for (const point of source) {
		if (!chosen(chosenAgent(point), selectedAgents) || !chosen(chosenWorkspace(point), selectedWorkspaces)) {
			continue;
		}
		const sum = sums.get(point.d);
		sums.set(point.d, {
			label: point.d,
			values: sum
				? [sum.values[0] + point.v[0], sum.values[1] + point.v[1], sum.values[2] + point.v[2], sum.values[3] + point.v[3]]
				: [...point.v],
		});
	}
	const points = [...sums.values()].sort((a, b) => a.label.localeCompare(b.label));

	const totals: [number, number, number, number] = [0, 0, 0, 0];
	for (const point of points) {
		for (let index = 0; index < 4; index += 1) {
			totals[index] += point.values[index]!;
		}
	}

	return `<div class="usage-view">`
		+ retention
		+ `<div class="actions">${ranges}</div>`
		+ `<div class="usage-filters"><div class="usage-filter-group"><span class="setting-label">Agents</span>${agents}</div>`
		+ `<div class="usage-filter-group"><span class="setting-label">Workspaces</span>${workspaces}</div></div>`
		+ renderAreaChart(points)
		+ renderChartLegend(totals)
		+ '<div class="note">Cache write is reported only by Claude; Codex and Google never report it, so it stays at 0 for them.</div>'
		+ '</div>';
}

/** A name as the input being edited: it holds a value only when a name was chosen, and shows the agent's own as its placeholder. */
function nameInput(label: string, attributes: string, name: string, fallback: string): string {
	const value = name === fallback ? '' : name;
	return `<input type="text" aria-label="${escapeHtml(label)}" ${attributes} value="${escapeHtml(value)}" placeholder="${escapeHtml(fallback)}">`;
}

/** A name as text, with the agent's own name beside it when the user chose another. */
function nameText(name: string, fallback: string): string {
	const original = name === fallback ? '' : ` <span class="muted">${escapeHtml(fallback)}</span>`;
	return `<span class="name-value">${escapeHtml(name)}</span>${original}`;
}

/**
 * The Models view: the provider name of each agent, in bold with one pencil that opens the
 * provider name and every model name under it for editing together, and the refresh button.
 * `editing` is the id of the agent whose names are inputs.
 */
export function renderModels(models: ModelsView, notice?: string, options: { refreshing?: boolean; editing?: string } = {}): string {
	const { refreshing = false, editing } = options;
	const status = refreshing
		? '<div class="note fetching" role="status"><progress aria-label="Fetching models"></progress> Fetching models from the agents…</div>'
		: notice ? `<div class="note" role="status">${escapeHtml(notice).replace(/\n/g, '<br>')}</div>` : '';
	const sections = models.agents.map(agent => {
		const id = escapeHtml(agent.agentId);
		const open = editing === agent.agentId;
		const empty = agent.models.length === 0 ? '<div class="note">No models yet; press Refresh to load them.</div>' : '';
		const rows = agent.models.map(model => `<div class="setting">${open
			? nameInput(`name of ${model.default}`, `data-models="model" data-agent="${id}" data-model="${escapeHtml(model.value)}"`, model.name, model.default)
			: nameText(model.name, model.default)}</div>`).join('');
		const head = open
			? `<div class="card-head">${nameInput('provider name', `data-models="provider" data-agent="${id}"`, agent.provider.name, agent.provider.default)}`
				+ `<div class="card-controls"><button data-action="saveNames" data-agent="${id}">Save</button><button class="secondary" data-action="cancelNames" data-agent="${id}">Cancel</button></div></div>`
			: `<div class="card-head"><h2>${nameText(agent.provider.name, agent.provider.default)}</h2>`
				+ `<button class="icon-button" data-action="editNames" data-agent="${id}" aria-label="Rename ${escapeHtml(agent.provider.name)} and its models" title="Rename">✎</button></div>`;
		return `<section class="card" data-agent="${id}" tabindex="-1">${head}${rows}${empty}</section>`;
	}).join('');
	return `<div class="note">Names shown in the model pickers. Use the pencil to rename a provider and its models; clearing a name restores the agent's own.</div>`
		+ status
		+ sections
		+ `<div class="actions"><button data-action="refreshModels"${refreshing ? ' disabled' : ''}>Refresh</button></div>`;
}
/** The page-local state of the Providers section, which a redraw must not lose. */
export interface ProviderUi {
	/** Providers whose Remove button was pressed once and now asks for confirmation. */
	readonly confirmRemove?: ReadonlySet<string>;
	/** Providers whose Replace key field is open. */
	readonly keyEntry?: ReadonlySet<string>;
	/** The type and label chosen in the Add provider row. */
	readonly add?: { readonly type?: string; readonly label?: string };
	/** The base URL typed for each provider, until it is sent. */
	readonly urlDrafts?: ReadonlyMap<string, string>;
	/** The header rows being edited for each provider, until they are sent. */
	readonly headerDrafts?: ReadonlyMap<string, ReadonlyArray<readonly [string, string]>>;
	/** What the last Add provider said. */
	readonly notice?: string;
}

const KEY_STATUS_TEXT: Record<ProviderCardState['keyStatus'], string> = {
	ok: 'Key accepted',
	rejected: 'Key rejected',
	unchecked: 'Key not checked',
	checking: 'Checking the key...',
};

function renderProviderAdd(types: ProviderTypeView[], ui: ProviderUi): string {
	const chosen = types.find(type => type.type === ui.add?.type) ?? types[0];
	const options = types.map(type => `<option value="${escapeHtml(type.type)}"${type.type === chosen?.type ? ' selected' : ''}>${escapeHtml(type.displayName)}</option>`).join('');
	const placeholder = chosen?.keyPrefix ? ` placeholder="${escapeHtml(chosen.keyPrefix)}..."` : '';
	const notice = ui.notice ? `<div class="error">${escapeHtml(ui.notice)}</div>` : '';
	const help = chosen?.keyHelpUrl && /^https?:\/\//i.test(chosen.keyHelpUrl)
		? `<div class="note"><a href="${escapeHtml(chosen.keyHelpUrl)}" target="_blank" rel="noopener">Get a key</a></div>`
		: '';
	return `<div class="add-agent">`
		+ `<div class="setting"><div class="setting-heading"><span class="setting-label">Add provider</span></div>`
		+ `<select aria-label="Provider type" data-provider-add="type">${options}</select></div>`
		+ `<div class="key-entry"><input type="text" aria-label="Label" placeholder="Label" data-provider-add="label" maxlength="20" autocomplete="off" spellcheck="false" value="${escapeHtml(ui.add?.label ?? '')}">`
		+ `<input type="password" aria-label="API key" data-provider-add="key" autocomplete="off" spellcheck="false"${placeholder}></div>`
		+ help
		+ `<div class="actions"><button data-action="addProvider">Add</button></div>`
		+ notice
		+ `</div>`;
}

function renderProviderHeaders(provider: ProviderCardState, ui: ProviderUi): string {
	const id = escapeHtml(provider.id);
	const rows = ui.headerDrafts?.get(provider.id) ?? Object.entries(provider.headers);
	const lines = rows.map(([name, value], index) => `<div class="add-account">`
		+ `<input type="text" aria-label="Header name" placeholder="Name" data-provider-field="headerName" data-provider="${id}" data-index="${index}" autocomplete="off" spellcheck="false" value="${escapeHtml(name)}">`
		+ `<input type="text" aria-label="Header value" placeholder="Value" data-provider-field="headerValue" data-provider="${id}" data-index="${index}" autocomplete="off" spellcheck="false" value="${escapeHtml(value)}">`
		+ `<button class="secondary" data-action="removeHeaderRow" data-provider="${id}" data-index="${index}" aria-label="Remove header">✕</button></div>`).join('');
	return `<div class="setting"><div class="setting-heading"><span class="setting-label">Extra headers</span></div>${lines}`
		+ `<div class="actions"><button class="secondary" data-action="addHeaderRow" data-provider="${id}">Add header</button>`
		+ `<button data-action="saveProviderHeaders" data-provider="${id}">Save headers</button></div></div>`;
}

function renderProvider(provider: ProviderCardState, ui: ProviderUi): string {
	const id = escapeHtml(provider.id);
	const disabled = provider.busy ? ' disabled' : '';
	const url = ui.urlDrafts?.get(provider.id) ?? provider.baseUrl;
	const resetUrl = provider.baseUrl !== provider.defaultBaseUrl
		? `<button class="secondary" data-action="resetProviderBaseUrl" data-provider="${id}"${disabled}>Use default</button>`
		: '';
	const keyText = provider.hasKey ? KEY_STATUS_TEXT[provider.keyStatus] : 'No key';
	const keyEntry = ui.keyEntry?.has(provider.id)
		? `<div class="key-entry"><input type="password" aria-label="New API key" data-provider-field="key" data-provider="${id}" autocomplete="off" spellcheck="false">`
			+ `<div class="actions"><button data-action="replaceProviderKey" data-provider="${id}"${disabled}>Replace</button><button class="secondary" data-action="cancelProviderKey" data-provider="${id}">Cancel</button></div></div>`
		: '';
	const remove = ui.confirmRemove?.has(provider.id)
		? `<div class="note">Remove ${escapeHtml(provider.displayName)}? Its key is deleted.</div>`
			+ `<div class="actions"><button class="secondary" data-action="confirmRemoveProvider" data-provider="${id}"${disabled}>Yes, remove</button>`
			+ `<button class="secondary" data-action="cancelRemoveProvider" data-provider="${id}">Keep</button></div>`
		: `<button class="secondary" data-action="removeProvider" data-provider="${id}"${disabled}>Remove</button>`;
	const { usage } = provider;
	const hasMeters = usage.status !== 'unsupported';
	const meters = !hasMeters && usage.windows.length === 0 && !usage.cacheMisses ? '' : `<div class="usage">${usage.windows.map(renderWindow).join('')}`
		+ (usage.cacheMisses ? renderCacheMisses(usage.cacheMisses) : '')
		+ (usage.status === 'loading' ? '<div class="note">Loading usage...</div>' : '')
		+ (usage.note ? `<div class="note">${escapeHtml(usage.note)}</div>` : '')
		+ (usage.error ? `<div class="error">${escapeHtml(usage.error)}</div>` : '')
		+ (hasMeters ? `<button class="link" data-action="refreshProviderUsage" data-provider="${id}">Refresh usage</button>` : '')
		+ `</div>`;
	return `<section class="card" data-provider-card="${id}" tabindex="-1">`
		+ `<div class="card-head"><h2>${escapeHtml(provider.displayName)}</h2>`
		+ `<div class="card-controls"><label class="toggle"><input type="checkbox" data-action="setProviderEnabled" data-provider="${id}"${provider.enabled ? ' checked' : ''}${disabled}> Enabled</label></div></div>`
		+ `<div class="actions"><span class="badge">${escapeHtml(keyText)}</span><button class="secondary" data-action="showProviderKey" data-provider="${id}"${disabled}>Replace key</button></div>`
		+ keyEntry
		+ `<div class="setting"><div class="setting-heading"><label class="setting-label" for="provider-url-${id}">Base URL</label></div>`
		+ `<input id="provider-url-${id}" type="text" data-provider-field="baseUrl" data-provider="${id}" autocomplete="off" spellcheck="false" value="${escapeHtml(url)}">`
		+ `<div class="actions"><button data-action="saveProviderBaseUrl" data-provider="${id}"${disabled}>Save URL</button>${resetUrl}</div></div>`
		+ renderProviderHeaders(provider, ui)
		+ `<div class="actions"><span>${provider.modelCount} ${provider.modelCount === 1 ? 'model' : 'models'}</span>`
		+ `<button class="secondary" data-action="refreshProviderModels" data-provider="${id}"${disabled}>Refresh models</button></div>`
		+ (provider.busy ? `<div class="note">${escapeHtml(provider.busy)}</div>` : '')
		+ (provider.error ? `<div class="error">${escapeHtml(provider.error)}</div>` : '')
		+ meters
		+ `<div class="actions">${remove}</div>`
		+ `</section>`;
}

/** The Providers section: an add row, then one card for each provider. */
export function renderProviders(providers: ProviderCardState[], types: ProviderTypeView[], ui: ProviderUi): string {
	return `<div class="card-head providers-head"><h2>Providers</h2></div>`
		+ providers.map(provider => renderProvider(provider, ui)).join('')
		+ (types.length > 0 ? renderProviderAdd(types, ui) : '');
}

export const GLOBAL_SETTINGS_ID = '*global';

function renderGlobalSettings(settings: SettingView[], open: boolean): string {
	if (settings.length === 0) {
		return '';
	}
	return `<details class="global-settings"${open ? ' open' : ''}><summary>Settings for all agents</summary><div class="settings">${settings.map(setting => renderSetting(undefined, setting)).join('')}</div></details>`;
}

export function renderCards(agents: AgentCardState[], openSettings: ReadonlySet<string> = new Set(), globalSettings: SettingView[] = [], keyEntry: ReadonlySet<string> = new Set(), accountUi: AccountUi = {}): string {
	// An extra account is a row inside its type's card, never a card or an entry of Add agent.
	const types = agents.filter(agent => agent.accountOf === undefined);
	const cards = types.filter(agent => agent.visible).map(agent => agent.accountsEnabled !== undefined
		? renderAccountCard(agent, agents.filter(item => item.accountOf === agent.id), openSettings.has(agent.id), keyEntry, accountUi)
		: renderCard(agent, openSettings.has(agent.id), keyEntry.has(agent.id))).join('');
	const available = types.filter(agent => !agent.visible);
	const choices = available.map(agent => `<button class="secondary add-choice" data-action="addAgent" data-agent="${escapeHtml(agent.id)}">${escapeHtml(agent.displayName)}</button>`).join('');
	const addAgent = available.length ? `<details class="add-agent"><summary>+ Add agent</summary>${choices}</details>` : '';
	return renderGlobalSettings(globalSettings, openSettings.has(GLOBAL_SETTINGS_ID)) + cards + addAgent;
}
