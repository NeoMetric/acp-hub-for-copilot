/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { UsageWindow } from '../core/adapter';
import { providerIdOf } from '../core/provider';
import { formatTokens } from './chart';
import { escapeHtml } from './html';
import { readyCountOf, type AttentionItem } from './attention';
import { icon } from './icons';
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
	return `<details class="setting-info"><summary aria-label="About ${escapeHtml(label)}">${icon('info')}</summary><span class="setting-help">${escapeHtml(description)}</span></details>`;
}

/** An undefined `agentId` renders a setting that applies to every agent. */
function renderSetting(agentId: string | undefined, setting: SettingView, disabled = false): string {
	const owner = agentId === undefined ? 'data-global="true"' : `data-agent="${escapeHtml(agentId)}"`;
	const attributes = `${owner} data-key="${escapeHtml(setting.key)}" data-type="${setting.type}" title="${escapeHtml(setting.description)}"${disabled ? ' disabled' : ''}`;
	const optionsHelp = (setting.options ?? []).map((option, index) => setting.optionDescriptions?.[index] ? `${option}: ${setting.optionDescriptions[index]}` : '').filter(Boolean).join(' ');
	const info = renderInfo(setting.label, [setting.description, optionsHelp].filter(Boolean).join(' '));
	const label = `<span class="lbl">${escapeHtml(setting.label)}${info}</span>`;
	const name = escapeHtml(setting.label);

	if (setting.type === 'boolean') {
		const checked = setting.value === true ? ' checked' : '';
		return `<div class="inline">${label}<input class="switch" type="checkbox" ${attributes} aria-label="${name}"${checked}></div>`;
	}

	if (setting.type === 'enum') {
		const options = setting.options ?? [];
		const optionDescriptions = setting.optionDescriptions ?? [];
		const items = options.map((option, index) => {
			const selected = option === setting.value ? ' selected' : '';
			const description = optionDescriptions[index] ? ` title="${escapeHtml(optionDescriptions[index])}"` : '';
			return `<option value="${escapeHtml(option)}"${description}${selected}>${escapeHtml(option)}</option>`;
		}).join('');
		return `<div class="fld">${label}<select class="field" aria-label="${name}" ${attributes}>${items}</select></div>`;
	}

	if (setting.type === 'number') {
		return `<div class="fld">${label}<input class="field" aria-label="${name}" type="number" ${attributes} value="${escapeHtml(String(setting.value))}"></div>`;
	}

	const text = Array.isArray(setting.value) ? setting.value.join(', ') : String(setting.value);
	return `<div class="fld">${label}<input class="field" aria-label="${name}" type="text" ${attributes} value="${escapeHtml(text)}"></div>`;
}

/** A meter above 80 percent is the one that is about to need the user, so it alone takes the signal colour. */
const SIGNAL_PERCENT = 80;

/** A cache hit rate is good when high, so only a window that measures use of a limit can take the signal. */
function isHitRate(window: UsageWindow): boolean {
	return window.label.endsWith('cache hit rate');
}

function renderWindow(window: UsageWindow): string {
	const percent = clampPercent(window.usedPercent);
	const resets = window.resets ? `<p class="caption">resets ${escapeHtml(window.resets)}</p>` : '';
	const description = window.label === 'Cumulative cache hit rate'
		? 'The token-weighted cache hit rate since this window opened, background requests included; subagent and compaction calls excluded.'
		: window.label === 'Last chat turn cache hit rate'
			? 'Cache hit rate over the last completed chat turn.'
			: window.label === 'Last background request cache hit rate'
				? 'Cache hit rate over the last completed background request.'
				: window.label === 'Last model call cache hit rate'
					? 'Cache hit rate of the latest model call.'
					: 'Share of this usage allowance used, as reported by the agent.';
	return `<div class="meter">`
		+ `<div class="meter-label"><span>${escapeHtml(window.label)} ${renderInfo(window.label, description)}</span><span class="num">${percent}%</span></div>`
		+ `<div class="bar${percent > SIGNAL_PERCENT && !isHitRate(window) ? ' signal' : ''}"><i style="width:${percent}%"></i></div>`
		+ resets
		+ `</div>`;
}

function renderCacheMisses(misses: NonNullable<AgentCardState['usage']['cacheMisses']>): string {
	const description = 'Calls that paid full price instead of reading the cache. Unexpected: lost mid-chat, worth checking. After idle: expired after 5 unused minutes, which is normal.';
	const unexpected = `${misses.unexpected} unexpected (${formatTokens(misses.lostTokens)} tokens)`;
	const idle = `${misses.expired} after idle (${formatTokens(misses.expiredLostTokens)} tokens)`;
	return `<div class="meter">`
		+ `<div class="meter-label"><span>Cache misses ${renderInfo('Cache misses', description)}</span><span class="num">${misses.unexpected + misses.expired}</span></div>`
		+ `<p class="caption">${escapeHtml(`${unexpected} · ${idle}`)}</p>`
		+ `</div>`;
}

function renderUsage(agent: AgentCardState): string {
	const usage = agent.usage;
	const parts: string[] = [];
	if (usage.status === 'unsupported') {
		parts.push('<p class="caption">Usage is not supported for this agent.</p>');
	}
	for (const window of usage.windows) {
		parts.push(renderWindow(window));
	}
	if (usage.cacheMisses) {
		parts.push(renderCacheMisses(usage.cacheMisses));
	}
	if (usage.status === 'loading') {
		parts.push('<p class="caption">Loading usage...</p>');
	}
	if (usage.note) {
		parts.push(`<p class="caption">${escapeHtml(usage.note)}</p>`);
	}
	if (usage.error) {
		parts.push(`<div class="error">${escapeHtml(usage.error)}</div>`);
	}
	return parts.join('');
}

function renderRefresh(action: string, hook: string, label: string): string {
	return `<button class="btn icon" data-action="${action}" ${hook} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${icon('refresh')}</button>`;
}

/** Secondary actions behind one button; the menu is a native disclosure, so it needs no script and a redraw closes it. */
function renderMore(label: string, items: string[]): string {
	if (items.length === 0) {
		return '';
	}
	return `<details class="menu-anchor"><summary class="btn icon" aria-label="More actions for ${escapeHtml(label)}" title="More actions">${icon('more')}</summary>`
		+ `<div class="menu" role="menu">${items.join('')}</div></details>`;
}

function renderInstallProgress(agent: AgentCardState): string {
	if (agent.install !== 'installing') {
		return '';
	}
	const value = agent.installPercent === undefined ? '' : ` value="${Math.round(agent.installPercent)}" max="100"`;
	return `<div class="meter"><div class="meter-label"><span>${escapeHtml(agent.busy ?? 'Installing...')}</span></div><progress aria-label="Installing agent"${value}></progress></div>`;
}

function renderInstallButton(agent: AgentCardState): string {
	return agent.install === 'not-installed'
		? `<button class="btn primary" data-action="install" data-agent="${escapeHtml(agent.id)}">Install</button>`
		: '';
}

/** What the entry's account is, in one line; a signed-out account is the thing that needs the user. */
function renderAccountLine(agent: AgentCardState): string {
	if (agent.hasSavedKey) {
		return '<p class="plan">API key saved</p>';
	}
	if (agent.signedIn === 'yes') {
		return '<p class="plan">Signed in</p>';
	}
	if (agent.signedIn === 'unknown') {
		return '<p class="plan">Account status unknown</p>';
	}
	return '<p class="plan needs">Signed out</p>';
}

function accountDisabled(agent: AgentCardState): string {
	return agent.install !== 'installed' || agent.busy ? ' disabled' : '';
}

function renderSignIn(agent: AgentCardState): string {
	if (agent.hasSavedKey || agent.signedIn === 'yes') {
		return '';
	}
	const id = escapeHtml(agent.id);
	if (agent.signedIn === 'unknown') {
		return `<button class="btn" data-action="signIn" data-agent="${id}"${accountDisabled(agent)}>Manage sign-in</button>`;
	}
	return `<button class="btn signal" data-action="signIn" data-agent="${id}"${accountDisabled(agent)}>Sign in</button>`;
}

function renderKeyMenu(agent: AgentCardState): string[] {
	const id = escapeHtml(agent.id);
	const disabled = accountDisabled(agent);
	const items: string[] = [];
	if (agent.apiKey) {
		items.push(`<button role="menuitem" data-action="showApiKey" data-agent="${id}"${disabled}>${agent.hasSavedKey ? 'Replace API key' : 'Use API key'}</button>`);
	}
	if (agent.hasSavedKey) {
		items.push(`<button role="menuitem" data-action="signOut" data-agent="${id}"${disabled}>Remove API key</button>`);
	}
	return items;
}

/** The buttons of an entry's account: its sign-in, the usage refresh and the key menu. */
function renderEntryActions(agent: AgentCardState): string {
	const refresh = agent.usage.status === 'unsupported' ? '' : renderRefresh('refreshUsage', `data-agent="${escapeHtml(agent.id)}"`, 'Refresh usage');
	return `<div class="foot"><span class="acts">${renderSignIn(agent)}</span><span class="acts rel">${refresh}${renderMore(entryName(agent) === 'Default' ? agent.displayName : entryName(agent), renderKeyMenu(agent))}</span></div>`;
}

/** The field an API key is typed into; the page keeps what was typed across redraws. */
function renderKeyEntry(agent: AgentCardState): string {
	if (!agent.apiKey) {
		return '';
	}
	const id = escapeHtml(agent.id);
	const label = escapeHtml(agent.apiKey.label);
	const placeholder = agent.apiKey.keyPrefix ? ` placeholder="${escapeHtml(agent.apiKey.keyPrefix)}..."` : '';
	return `<div class="row"><input class="field" type="password" aria-label="${label}" data-key-input="true" data-agent="${id}" autocomplete="off" spellcheck="false"${placeholder}>`
		+ `<button class="btn primary" data-action="saveApiKey" data-agent="${id}">Save</button><button class="btn" data-action="cancelApiKey" data-agent="${id}">Cancel</button></div>`;
}

function renderUninstall(agent: AgentCardState): string {
	if (!agent.removable || agent.install !== 'installed') {
		return '';
	}
	return `<div class="end"><button class="btn uninstall" data-action="uninstall" data-agent="${escapeHtml(agent.id)}"${agent.busy ? ' disabled' : ''}>Uninstall agent</button></div>`;
}

function renderSettingsPanel(agent: AgentCardState): string {
	const settings = agent.settings.map(setting => renderSetting(agent.id, setting)).join('');
	return `<div class="drawer">${settings}${renderUninstall(agent)}</div>`;
}

/** What an operation on an entry shows under it: its busy text, the sign-in page it waits for, and its error. */
function renderStatus(agent: AgentCardState, showError = true): string {
	const id = escapeHtml(agent.id);
	const busy = agent.busy ? `<p class="caption">${escapeHtml(agent.busy)}</p>` : '';
	const error = showError && agent.error ? `<div class="error">${escapeHtml(agent.error)}</div>` : '';
	const signInUrl = agent.signInUrl
		? `<div class="steps"><p class="caption">${escapeHtml(agent.signInUrl.message)}</p>`
			+ `<p class="caption">Browser did not open? Paste this URL into any browser:</p>`
			+ `<div class="sign-in-url mono">${escapeHtml(agent.signInUrl.url)}</div>`
			+ `<div class="row"><button class="btn sm" data-action="copySignInUrl" data-agent="${id}">${icon('copy')}Copy URL</button>`
			+ `<button class="btn sm" data-action="openSignInUrl" data-agent="${id}">Open in browser${icon('external')}</button></div>`
			+ (agent.signInUrl.codeEntry
				? `<div class="row"><input class="field" type="text" aria-label="Sign-in code" placeholder="Paste the code here" data-code-input="true" data-agent="${id}" autocomplete="off" spellcheck="false">`
				+ `<button class="btn primary" data-action="submitSignInCode" data-agent="${id}">Submit code</button></div>`
				: '')
			+ `</div>`
		: '';
	return busy + signInUrl + error;
}

function renderSettingsButton(agent: AgentCardState, settingsOpen: boolean): string {
	return `<button class="btn" data-action="toggleSettings" data-agent="${escapeHtml(agent.id)}" aria-label="Settings for ${escapeHtml(agent.displayName)}" aria-expanded="${settingsOpen}">${icon('settings')}Settings</button>`;
}

function renderCard(agent: AgentCardState, settingsOpen: boolean, keyOpen: boolean): string {
	const id = escapeHtml(agent.id);
	const checked = agent.enabled ? ' checked' : '';

	return `<section class="panel" data-agent="${id}" tabindex="-1">`
		+ `<div class="panel-head"><h2 class="name">${escapeHtml(agent.displayName)}</h2>`
		+ `<label class="tog">Enabled<input class="switch" type="checkbox" data-action="setEnabled" data-agent="${id}"${checked}></label></div>`
		+ renderAccountLine(agent)
		+ renderInstallProgress(agent)
		+ (keyOpen ? renderKeyEntry(agent) : '')
		+ renderStatus(agent)
		+ renderUsage(agent)
		+ `<div class="foot"><span class="acts">${renderInstallButton(agent)}${renderSignIn(agent)}</span>`
		+ `<span class="acts rel">${agent.usage.status === 'unsupported' ? '' : renderRefresh('refreshUsage', `data-agent="${id}"`, 'Refresh usage')}`
		+ `${renderSettingsButton(agent, settingsOpen)}${renderMore(agent.displayName, renderKeyMenu(agent))}</span></div>`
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
				? `<p class="caption">Remove ${escapeHtml(entry.accountName)} ? Its sign-in, API key and saved chats are deleted.</p>`
					+ `<div class="row"><button class="btn" data-action="confirmRemoveAccount" data-agent="${entryId}"${disabled}>Yes, remove</button>`
					+ `<button class="btn" data-action="cancelRemoveAccount" data-agent="${entryId}">Keep</button></div>`
				: `<div class="row"><button class="btn" data-action="removeAccount" data-agent="${entryId}"${disabled}>Remove account</button></div>`;
		}
		return `<div class="acct-settings"><div class="account-name">${escapeHtml(entryName(entry))}</div>${settings}${remove}</div>`;
	}).join('');
	const draft = ui.nameDrafts?.get(type.id) ?? '';
	const nameInputId = `new-account-name-${id}`;
	const add = `<div class="fld"><label for="${nameInputId}">Account name</label>`
		+ `<div class="row"><input class="field" id="${nameInputId}" type="text" data-account-name="true" data-agent="${id}" maxlength="20" autocomplete="off" spellcheck="false" value="${escapeHtml(draft)}">`
		+ `<button class="btn" data-action="addAccount" data-agent="${id}"${disabled}>Add</button></div></div>`;
	const crowded = accounts.length > ACCOUNT_NOTE_THRESHOLD
		? '<p class="caption">Each account runs its own processes, so many accounts use more memory.</p>'
		: '';
	return `<div class="drawer">${shared}<h3 class="per-account">Per account</h3>${perAccount}${add}${crowded}${renderUninstall(type)}</div>`;
}

/** One card for an agent that has accounts: a row for Default and one for each extra account. */
function renderAccountCard(type: AgentCardState, accounts: AgentCardState[], settingsOpen: boolean, keyEntry: ReadonlySet<string>, ui: AccountUi): string {
	const id = escapeHtml(type.id);
	const rows = [type, ...accounts].map(entry => {
		const entryId = escapeHtml(entry.id);
		return `<div class="acct" data-account="${entryId}" tabindex="-1">`
			+ `<div class="acct-head"><span class="name">${escapeHtml(entryName(entry))}</span>`
			+ `<label class="tog">Enabled<input class="switch" type="checkbox" data-action="setEnabled" data-agent="${entryId}"${entry.enabled ? ' checked' : ''}></label></div>`
			+ renderAccountLine(entry)
			+ (keyEntry.has(entry.id) ? renderKeyEntry(entry) : '')
			+ renderStatus(entry, entry.accountOf !== undefined)
			+ renderUsage(entry)
			+ renderEntryActions(entry)
			+ `</div>`;
	}).join('');
	// The type entry's error comes from adding or removing an account, so it belongs to the card, not to the Default row.
	const cardError = type.error ? `<div class="error">${escapeHtml(type.error)}</div>` : '';
	return `<section class="panel" data-agent="${id}" tabindex="-1">`
		+ `<div class="panel-head"><h2 class="name">${escapeHtml(type.displayName)}</h2>`
		+ `<label class="tog">Enabled<input class="switch" type="checkbox" data-action="setAccountsEnabled" data-agent="${id}"${type.accountsEnabled ? ' checked' : ''}></label></div>`
		+ renderInstallProgress(type)
		+ cardError
		+ rows
		+ `<div class="foot"><span class="acts">${renderInstallButton(type)}</span><span class="acts">${renderSettingsButton(type, settingsOpen)}</span></div>`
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
export function renderAttention(item: AttentionItem | undefined, busy = false): string {
	if (!item) {
		return '<div class="attention quiet"><span class="dot ok"></span><span>All agents ready</span></div>';
	}
	const id = escapeHtml(item.targetId);
	const button = item.kind === 'signIn'
		? `<button class="btn signal" data-action="signIn" data-agent="${id}"${busy ? ' disabled' : ''}>Sign in</button>`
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
		+ `<button class="btn signal" data-action="startServer"${starting ? ' disabled' : ''}>${starting ? 'Starting…' : 'Start server'}</button>`
		+ `<p class="caption">${escapeHtml(reason)}</p>`
		+ `<p class="caption">Or run it yourself: paste this in a terminal.</p>`
		+ `<pre><code>${escapeHtml(SERVER_COMMAND)}</code></pre>`
		+ `<p class="caption">Or set <code>acpHub.server.autoStart</code> to on, and a window starts it for you.</p>`
		+ `</div></main>`;
}
/** The Server settings view: the port, which applies after a restart, and the restart itself. */
export function renderServerSettings(server: ServerView, draftPort: string | undefined, error?: string): string {
	const locked = server.portFromEnv ? ' disabled' : '';
	const value = draftPort ?? String(server.savedPort);
	const pending = server.savedPort !== server.port
		? `<p class="caption">Running on ${server.port}; ${server.savedPort} is used after a restart.</p>`
		: '';
	const fromEnv = server.portFromEnv ? '<p class="caption">The port is set by ACP_HUB_PORT, so a saved port is ignored.</p>' : '';
	const address = `<article class="panel"><div class="panel-head"><h2>Address</h2></div>`
		+ `<div class="fld"><span class="lbl">Base URL</span><span class="code mono">http://127.0.0.1:${server.port}/v1</span></div>`
		+ '<p class="caption">After a port change, run ACP Hub: Sync Models and restart the Copilot CLI so its providers.json points at the new address.</p>'
		+ `</article>`;
	const port = `<article class="panel"><div class="panel-head"><h2>Port</h2></div>`
		+ `<span class="lbl">Listening port${renderInfo('Port', 'Port the server listens on (127.0.0.1 only). A new port applies at the next start.')}</span>`
		+ `<div class="row"><input class="field port" aria-label="Port" type="number" min="1" max="65535" data-server-port="true" value="${escapeHtml(value)}"${locked}>`
		+ `<button class="btn" data-action="saveServerPort"${locked}>Save</button></div>`
		+ pending + fromEnv
		+ (error ? `<div class="error">${escapeHtml(error)}</div>` : '')
		+ `</article>`;
	const restart = `<article class="panel wide"><div class="panel-head"><h2>Restart</h2>`
		+ `<button class="btn" data-action="restartServer">${icon('refresh')}Restart server</button></div>`
		+ '<p class="caption">Restarting stops the server and ends any existing sessions.</p></article>';
	return `<div class="page-head"><div><h1>Server</h1><p class="subtitle">Local address and port</p></div></div>`
		+ `<div class="grid-2">${address}${port}${restart}</div>`;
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
	const head = `<div class="page-head"><div><h1>Usage</h1><p class="subtitle">Tokens over time, from the history ACP Hub keeps</p></div></div>`;
	const retention = `<div class="retain"><label class="lbl" for="usage-retention">Keep history for</label>${renderInfo('Keep history for', 'Days of token usage kept. Lowering it permanently deletes older days.')}`
		+ `<input class="field num" id="usage-retention" type="number" data-retention="true" min="1" max="365" value="${view.retentionDays}">`
		+ `<button class="btn" data-action="setRetentionDays">Save</button></div>`;

	if (view.empty) {
		return `${head}<div class="usage-view">`
			+ '<p class="caption">Recording starts now; usage before this update was never stored.</p>'
			+ `${retention}</div>`;
	}

	const ranges = USAGE_RANGES.filter(range => range.value !== 'all' || view.retentionDays > 30)
		.map(range => `<button data-action="setUsageRange" data-range="${range.value}" aria-pressed="${selection.range === range.value}">${range.label}</button>`)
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
	const chip = (attributes: string, label: string, pressed: boolean): string =>
		`<button class="chip" type="button" ${attributes} aria-pressed="${pressed}">${escapeHtml(label)}</button>`;

	const agents = view.agents
		.map(agent => chip(`data-agent-filter="${escapeHtml(agent.id)}"`, agent.name, selectedAgents.has(agent.id)))
		.join('');
	const workspaces = view.workspaces
		.map(workspace => chip(`data-workspace-filter="${escapeHtml(workspace.id)}"`, workspace.name, selectedWorkspaces.has(workspace.id)))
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

	return head + `<div class="usage-view">`
		+ `<div class="filters">`
		+ `<div class="frow"><span class="l">Range</span><div class="seg" role="group" aria-label="Range">${ranges}</div></div>`
		+ `<div class="frow"><span class="l">Agents</span><div class="chips" role="group" aria-label="Agents">${agents}</div></div>`
		+ `<div class="frow"><span class="l">Workspaces</span><div class="chips" role="group" aria-label="Workspaces">${workspaces}</div></div>`
		+ `</div>`
		+ `<article class="panel chart-panel"><div class="panel-head"><h2>Tokens spent</h2>${renderChartLegend(totals)}</div>`
		+ renderAreaChart(points)
		+ '<p class="caption">Cache write is reported only by Claude; Codex and Google never report it, so it stays at 0 for them.</p>'
		+ '</article>'
		+ retention
		+ '</div>';
}

/** A name as the input being edited: it holds a value only when a name was chosen, and shows the agent's own as its placeholder. */
function nameInput(label: string, attributes: string, name: string, fallback: string): string {
	const value = name === fallback ? '' : name;
	return `<input class="field" type="text" aria-label="${escapeHtml(label)}" ${attributes} value="${escapeHtml(value)}" placeholder="${escapeHtml(fallback)}">`;
}

/** A name as text, with the agent's own name beside it when the user chose another. */
function nameText(name: string, fallback: string): string {
	const original = name === fallback ? '' : ` <span class="muted">was ${escapeHtml(fallback)}</span>`;
	return `${escapeHtml(name)}${original}`;
}

/**
 * The Models view: one list for each agent, headed by its provider name with one Rename button
 * that opens the provider name and every model name under it for editing together, and the
 * refresh button. Each model is its name with its id in mono underneath, so no column labels are
 * needed. `editing` is the id of the agent whose names are inputs.
 */
export function renderModels(models: ModelsView, notice?: string, options: { refreshing?: boolean; editing?: string } = {}): string {
	const { refreshing = false, editing } = options;
	const status = refreshing
		? '<p class="caption fetching" role="status"><progress aria-label="Fetching models"></progress> Fetching models from the agents…</p>'
		: notice ? `<p class="caption" role="status">${escapeHtml(notice).replace(/\n/g, '<br>')}</p>` : '';
	const refresh = `<button class="btn icon sm" data-action="refreshModels" aria-label="Refresh models" title="Refresh models"${refreshing ? ' disabled' : ''}>${icon('refresh')}</button>`;
	const sections = models.agents.map(agent => {
		const id = escapeHtml(agent.agentId);
		const open = editing === agent.agentId;
		const empty = agent.models.length === 0 ? '<p class="more">No models yet; press Refresh to load them.</p>' : '';
		const rows = agent.models.map(model => {
			const modelId = `<span class="sub mono">${escapeHtml(model.value)}</span>`;
			return open
				? `<li>${nameInput(`name of ${model.default}`, `data-models="model" data-agent="${id}" data-model="${escapeHtml(model.value)}"`, model.name, model.default)}${modelId}</li>`
				: `<li><span class="nm">${nameText(model.name, model.default)}</span>${modelId}</li>`;
		}).join('');
		const table = agent.models.length === 0 ? '' : `<ul class="models">${rows}</ul>`;
		const count = agent.models.length === 0 ? '' : `<span class="count">${agent.models.length} ${agent.models.length === 1 ? 'model' : 'models'}</span>`;
		const head = open
			? `<div class="group-head">${nameInput('provider name', `data-models="provider" data-agent="${id}"`, agent.provider.name, agent.provider.default)}`
				+ `<span class="acts"><button class="btn sm" data-action="cancelNames" data-agent="${id}">Cancel</button><button class="btn primary sm" data-action="saveNames" data-agent="${id}">Save</button></span></div>`
			: `<div class="group-head"><div class="group-title"><h2 class="name">${nameText(agent.provider.name, agent.provider.default)}</h2>${count}</div>`
				+ `<span class="acts"><button class="btn sm" data-action="editNames" data-agent="${id}" aria-label="Rename ${escapeHtml(agent.provider.name)} and its models">Rename</button>${refresh}</span></div>`;
		return `<section class="panel group" data-agent="${id}" tabindex="-1">${head}${table}${empty}</section>`;
	}).join('');
	return `<div class="page-head"><div><h1>Models</h1><p class="subtitle">Names shown in the model pickers. Use Rename to change a provider and its models; clearing a name restores the agent's own.</p></div></div>`
		+ status
		+ sections;
}
/** The page-local state of the Providers section, which a redraw must not lose. */
export interface ProviderUi {
	/** Providers whose Remove button was pressed once and now asks for confirmation. */
	readonly confirmRemove?: ReadonlySet<string>;
	/** Providers whose Replace key field is open. */
	readonly keyEntry?: ReadonlySet<string>;
	/** Types selected from Add API Key provider, before their first key is saved. */
	readonly adding?: ReadonlySet<string>;
	readonly addDrafts?: ReadonlyMap<string, string>;
	readonly openSettings?: ReadonlySet<string>;
	readonly pendingAdds?: ReadonlyMap<string, string>;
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

function renderProviderHelp(type: ProviderTypeView): string {
	return type.keyHelpUrl && /^https?:\/\//i.test(type.keyHelpUrl)
		? `<a class="link" href="${escapeHtml(type.keyHelpUrl)}" target="_blank" rel="noopener">Get a key${icon('external')}</a>`
		: '';
}

function renderProviderAdd(type: ProviderTypeView, ui: ProviderUi, additional: boolean): string {
	const id = escapeHtml(type.type);
	const label = ui.addDrafts?.get(type.type) ?? '';
	const disabled = ui.pendingAdds?.has(type.type) ? ' disabled' : '';
	const placeholder = type.keyPrefix ? ` placeholder="${escapeHtml(type.keyPrefix)}..."` : '';
	const name = additional
		? `<div class="fld"><label for="provider-add-label-${id}">Account label</label><input class="field" id="provider-add-label-${id}" type="text" data-provider-add="label" data-provider-type="${id}" maxlength="20" autocomplete="off" spellcheck="false" value="${escapeHtml(label)}"${disabled}></div>`
		: '';
	const preview = type.idPrefix
		? `<p class="caption preview">Its models appear as <span class="mono" data-provider-preview="${id}">${escapeHtml(providerIdOf(type.idPrefix, label))}/&lt;model&gt;</span></p>` : '';
	return name
		+ `<div class="fld"><label for="provider-add-key-${id}">API key</label><input class="field" id="provider-add-key-${id}" type="password" data-provider-add="key" data-provider-type="${id}" autocomplete="off" spellcheck="false"${placeholder}${disabled}></div>`
		+ `<div class="row"><button class="btn primary" data-action="addProvider" data-provider-type="${id}"${disabled}>${additional ? `${icon('plus')}Add` : 'Save'}</button>`
		+ (!additional ? `<button class="btn" data-action="cancelProviderAdd" data-provider-type="${id}"${disabled}>Cancel</button>` : '')
		+ renderProviderHelp(type) + `</div>` + preview;
}

function renderProviderHeaders(provider: ProviderCardState, ui: ProviderUi): string {
	const id = escapeHtml(provider.id);
	const rows = ui.headerDrafts?.get(provider.id) ?? Object.entries(provider.headers);
	const lines = rows.map(([name, value], index) => `<div class="row">`
		+ `<input class="field" type="text" aria-label="Header name" placeholder="Name" data-provider-field="headerName" data-provider="${id}" data-index="${index}" autocomplete="off" spellcheck="false" value="${escapeHtml(name)}">`
		+ `<input class="field" type="text" aria-label="Header value" placeholder="Value" data-provider-field="headerValue" data-provider="${id}" data-index="${index}" autocomplete="off" spellcheck="false" value="${escapeHtml(value)}">`
		+ `<button class="btn icon" data-action="removeHeaderRow" data-provider="${id}" data-index="${index}" aria-label="Remove header">${icon('close')}</button></div>`).join('');
	return `<div class="fld"><span class="lbl">Extra headers</span>${lines}`
		+ `<div class="row"><button class="btn sm" data-action="addHeaderRow" data-provider="${id}">${icon('plus')}Add header</button>`
		+ `<button class="btn primary sm" data-action="saveProviderHeaders" data-provider="${id}">Save headers</button></div></div>`;
}

function renderProviderConnection(provider: ProviderCardState, ui: ProviderUi): string {
	const id = escapeHtml(provider.id);
	const disabled = provider.busy ? ' disabled' : '';
	const url = ui.urlDrafts?.get(provider.id) ?? provider.baseUrl;
	const resetUrl = provider.baseUrl !== provider.defaultBaseUrl
		? `<button class="btn" data-action="resetProviderBaseUrl" data-provider="${id}"${disabled}>Use default</button>`
		: '';
	return `<div class="fld"><label for="provider-url-${id}">Base URL</label>`
		+ `<input class="field mono" id="provider-url-${id}" type="text" data-provider-field="baseUrl" data-provider="${id}" autocomplete="off" spellcheck="false" value="${escapeHtml(url)}">`
		+ `<div class="row"><button class="btn sm" data-action="saveProviderBaseUrl" data-provider="${id}"${disabled}>Save URL</button>${resetUrl}</div></div>`
		+ renderProviderHeaders(provider, ui);
}

function renderProviderKey(provider: ProviderCardState, ui: ProviderUi, type: ProviderTypeView): string {
	const id = escapeHtml(provider.id);
	const disabled = provider.busy ? ' disabled' : '';
	return !provider.hasKey || ui.keyEntry?.has(provider.id)
		? `<div class="row"><input class="field" type="password" aria-label="New API key" data-provider-field="key" data-provider="${id}" autocomplete="off" spellcheck="false">`
			+ `<button class="btn primary" data-action="replaceProviderKey" data-provider="${id}"${disabled}>${provider.hasKey ? 'Replace' : 'Save'}</button>`
			+ (provider.hasKey ? `<button class="btn" data-action="cancelProviderKey" data-provider="${id}">Cancel</button>` : '')
			+ `</div><div class="row">${renderProviderHelp(type)}</div>`
		: '';
}

function renderProviderAccountSettings(provider: ProviderCardState, ui: ProviderUi): string {
	const id = escapeHtml(provider.id);
	const disabled = provider.busy ? ' disabled' : '';
	const remove = ui.confirmRemove?.has(provider.id)
		? `<p class="caption">Remove ${escapeHtml(provider.displayName)}? Its key is deleted.</p>`
			+ `<div class="row"><button class="btn" data-action="confirmRemoveProvider" data-provider="${id}"${disabled}>Yes, remove</button>`
			+ `<button class="btn" data-action="cancelRemoveProvider" data-provider="${id}">Keep</button></div>`
		: `<button class="btn" data-action="removeProvider" data-provider="${id}"${disabled}>Remove account</button>`;
	return `<div class="acct-settings"><div class="account-name">${escapeHtml(provider.label || 'Default')}</div>`
		+ `<div class="row"><button class="btn sm" data-action="showProviderKey" data-provider="${id}"${disabled}>Replace key</button>${remove}</div></div>`;
}

function renderProviderAccount(provider: ProviderCardState, ui: ProviderUi, type: ProviderTypeView, named: boolean): string {
	const id = escapeHtml(provider.id);
	const disabled = provider.busy ? ' disabled' : '';
	const { usage } = provider;
	const hasMeters = usage.status !== 'unsupported';
	const meters = !hasMeters && usage.windows.length === 0 && !usage.cacheMisses ? '' : usage.windows.map(renderWindow).join('')
		+ (usage.cacheMisses ? renderCacheMisses(usage.cacheMisses) : '')
		+ (usage.status === 'loading' ? '<p class="caption">Loading usage...</p>' : '')
		+ (usage.note ? `<p class="caption">${escapeHtml(usage.note)}</p>` : '')
		+ (usage.error ? `<div class="error">${escapeHtml(usage.error)}</div>` : '');
	const refreshUsage = hasMeters ? renderRefresh('refreshProviderUsage', `data-provider="${id}"`, 'Refresh usage') : '';
	const keyText = provider.hasKey ? KEY_STATUS_TEXT[provider.keyStatus] : 'API key needed';
	return `<div${named ? ' class="acct"' : ''} data-provider-account="${id}" tabindex="-1">`
		+ (named ? `<div class="acct-head"><span class="name">${escapeHtml(provider.label || 'Default')}</span>`
			+ `<label class="tog">Enabled<input class="switch" type="checkbox" data-action="setProviderEnabled" data-provider="${id}"${provider.enabled ? ' checked' : ''}${disabled}></label></div>` : '')
		+ `<p class="plan${provider.hasKey ? '' : ' needs'}">${escapeHtml(keyText)}${provider.hasKey ? ` · ${provider.modelCount} models` : ''}</p>`
		+ renderProviderKey(provider, ui, type)
		+ (provider.busy ? `<p class="caption">${escapeHtml(provider.busy)}</p>` : '')
		+ (provider.error ? `<div class="error">${escapeHtml(provider.error)}</div>` : '')
		+ meters
		+ `<div class="foot"><span class="acts"></span><span class="acts">${refreshUsage}`
		+ renderMore(provider.displayName, [`<button role="menuitem" data-action="showProviderKey" data-provider="${id}"${disabled}>Replace API key</button>`]) + `</span></div></div>`;
}

function renderProviderGroup(type: ProviderTypeView, accounts: ProviderCardState[], ui: ProviderUi): string {
	const id = escapeHtml(type.type);
	const first = accounts[0];
	const open = ui.openSettings?.has(type.type) === true;
	const busy = accounts.some(account => account.busy) ? ' disabled' : '';
	const enabled = accounts.some(account => account.enabled);
	const settings = first && open
		? `<div class="drawer"><h3>Shared</h3><p class="caption">Saving the URL or headers applies to all accounts.</p>`
			+ (accounts.some(account => account.baseUrl !== first.baseUrl || JSON.stringify(Object.entries(account.headers).sort()) !== JSON.stringify(Object.entries(first.headers).sort()))
				? '<p class="caption">Accounts currently use different connection settings. The fields show the first account; saving replaces that setting for all accounts.</p>' : '')
			+ renderProviderConnection(first, ui)
			+ `<h3 class="per-account">Per account</h3>`
			+ accounts.map(account => renderProviderAccountSettings(account, ui)).join('')
			+ `<h3 class="per-account">Add account</h3>` + renderProviderAdd(type, ui, true) + `</div>` : '';
	return `<section class="panel" data-provider-card="${escapeHtml(first?.id ?? type.type)}" tabindex="-1">`
		+ `<div class="panel-head"><h2 class="name">${escapeHtml(type.displayName)}</h2>`
		+ (first ? `<label class="tog">Enabled<input class="switch" type="checkbox" data-action="setProviderTypeEnabled" data-provider-type="${id}"${enabled ? ' checked' : ''}${busy}></label>` : '') + `</div>`
		+ (first ? accounts.map(account => renderProviderAccount(account, ui, type, accounts.length > 1 || Boolean(account.label))).join('')
			: `<p class="plan needs">API key needed</p>` + renderProviderAdd(type, ui, false))
		+ (first ? `<div class="foot card-foot"><span class="acts"><button class="btn" data-action="refreshProviderTypeModels" data-provider-type="${id}"${busy}>${icon('refresh')}Refresh models</button></span>`
			+ `<span class="acts"><button class="btn" data-action="toggleProviderSettings" data-provider-type="${id}" aria-label="Settings for ${escapeHtml(type.displayName)}" aria-expanded="${open}">${icon('settings')}Settings</button></span></div>` : '')
		+ settings + `</section>`;
}

/** One card per API type, with separate keys, switches and usage for its accounts. */
export function renderProviders(providers: ProviderCardState[], types: ProviderTypeView[], ui: ProviderUi): string {
	const groups = new Map(types.map(type => [type.type, type]));
	for (const provider of providers) {
		if (!groups.has(provider.type)) {
			groups.set(provider.type, { type: provider.type, displayName: provider.typeName, defaultBaseUrl: provider.defaultBaseUrl });
		}
	}
	const available = types.filter(type => !providers.some(provider => provider.type === type.type) && !ui.adding?.has(type.type));
	const choices = available.map(type => `<button role="menuitem" data-action="selectProviderType" data-provider-type="${escapeHtml(type.type)}">${escapeHtml(type.displayName)}</button>`).join('');
	const add = choices ? `<details class="menu-anchor"><summary class="btn">${icon('plus')}Add API Key provider</summary><div class="menu" role="menu">${choices}</div></details>` : '';
	const cards = [...groups.values()].filter(type => providers.some(provider => provider.type === type.type) || ui.adding?.has(type.type))
		.map(type => renderProviderGroup(type, providers.filter(provider => provider.type === type.type), ui)).join('');
	const ready = providers.filter(provider => provider.enabled && provider.hasKey && provider.keyStatus !== 'rejected').length;
	const needsKey = providers.filter(provider => provider.enabled && (!provider.hasKey || provider.keyStatus === 'rejected')).length + (ui.adding?.size ?? 0);
	return `<div class="provider-section"><div class="page-head"><div><h1>API Key providers</h1><p class="subtitle">${ready} ready${needsKey ? ` · ${needsKey} needs a key` : ''}</p></div>${add}</div>`
		+ (ui.notice ? `<div class="error" role="status">${escapeHtml(ui.notice)}</div>` : '')
		+ (cards ? `<div class="grid-2">${cards}</div>` : '<p class="empty">Add an API Key provider to use a model API with your own key.</p>') + `</div>`;
}

export const GLOBAL_SETTINGS_ID = '*global';

export function renderGlobalSettings(settings: SettingView[], open: boolean): string {
	if (settings.length === 0 || !open) {
		return '';
	}
	const full = settings.some(setting => setting.key === 'resume.transcriptDetail' && setting.value === 'full');
	return `<section class="panel global-settings"><div class="panel-head"><h2>Settings for all ACP agents</h2>`
		+ `<button class="btn icon" data-action="toggleSettings" data-agent="${GLOBAL_SETTINGS_ID}" aria-label="Close settings for all ACP agents">${icon('close')}</button></div>`
		+ `<p class="caption">Applies to ACP agent processes, not API Key providers.</p>`
		+ settings.map(setting => renderSetting(undefined, setting, full && (setting.key === 'resume.transcriptMaxCharacters' || setting.key === 'resume.transcriptMaxToolResultCharacters'))).join('') + `</section>`;
}

export function renderCards(agents: AgentCardState[], openSettings: ReadonlySet<string> = new Set(), globalSettings: SettingView[] = [], keyEntry: ReadonlySet<string> = new Set(), accountUi: AccountUi = {}): string {
	// An extra account is a row inside its type's card, never a card or an entry of Add agent.
	const types = agents.filter(agent => agent.accountOf === undefined);
	const cards = types.filter(agent => agent.visible).map(agent => agent.accountsEnabled !== undefined
		? renderAccountCard(agent, agents.filter(item => item.accountOf === agent.id), openSettings.has(agent.id), keyEntry, accountUi)
		: renderCard(agent, openSettings.has(agent.id), keyEntry.has(agent.id))).join('');
	const available = types.filter(agent => !agent.visible);
	const choices = available.map(agent => `<button role="menuitem" data-action="addAgent" data-agent="${escapeHtml(agent.id)}">${escapeHtml(agent.displayName)}</button>`).join('');
	const addAgent = available.length
		? `<details class="menu-anchor add-agent"><summary class="btn">${icon('plus')}Add ACP agent</summary><div class="menu" role="menu">${choices}</div></details>`
		: '';
	const { ready, needsSignIn } = readyCountOf(agents);
	const subtitle = `${ready} ready${needsSignIn > 0 ? ` · ${needsSignIn} needs sign-in` : ''}`;
	const globalButton = globalSettings.length ? `<button class="btn" data-action="toggleSettings" data-agent="${GLOBAL_SETTINGS_ID}" aria-expanded="${openSettings.has(GLOBAL_SETTINGS_ID)}">${icon('settings')}Settings for all ACP agents</button>` : '';
	return `<div class="page-head"><div><h1>ACP agents</h1><p class="subtitle">${subtitle}</p></div><span class="acts">${globalButton}${addAgent}</span></div>`
		+ renderGlobalSettings(globalSettings, openSettings.has(GLOBAL_SETTINGS_ID))
		+ (cards ? `<div class="grid-2">${cards}</div>` : '');
}
