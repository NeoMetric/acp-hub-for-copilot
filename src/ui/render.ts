/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { MAX_NAME_LENGTH, nameShapeProblem, prefixFor, slugOf } from '../core/accountNames';
import type { UsageWindow } from '../core/adapter';
import { formatTokens } from './chart';
import { escapeHtml } from './html';
import { readyCountOf, type AttentionItem } from './attention';
import { icon } from './icons';
import { SERVER_COMMAND } from './serverCommand';
import type { AgentCardState, AgentHostToolsView, ToolPanelView, ModelsView, ProviderCardState, ProviderTypeView, ServerView, SettingView, UsageHistoryView, UsagePoint } from './messages';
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
export function renderSetting(agentId: string | undefined, setting: SettingView, disabled = false): string {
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
	const action = agent.installAction;
	if (!action || agent.install === 'installing') {
		return '';
	}
	return `<button class="btn primary" data-action="install" data-agent="${escapeHtml(agent.id)}"${agent.busy ? ' disabled' : ''}>${action.kind === 'update' ? 'Update' : 'Install'} ${escapeHtml(action.version)}</button>`;
}

/** The status beside an account's name; a signed-out account is the thing that needs the user. */
function accountStatus(agent: AgentCardState, agentOn: boolean): string {
	if (!agent.enabled || !agentOn) {
		return '<span class="st">Off</span>';
	}
	if (agent.signedIn === 'yes') {
		return '<span class="st">Signed in</span>';
	}
	if (agent.signedIn === 'unknown') {
		return '<span class="st">Account status unknown</span>';
	}
	return '<span class="st needs">Signed out</span>';
}

/** The first line of an account: its own switch, its name and status, then its actions. */
function renderAccountLineOf(options: { name: string; hook: string; enabled: boolean; disabled?: string; status: string; actions: string }): string {
	const { name, hook, enabled, disabled = '', status, actions } = options;
	return `<div class="acct-line"><input class="switch sm" type="checkbox" aria-label="Use ${escapeHtml(name)}" ${hook}${enabled ? ' checked' : ''}${disabled}>`
		+ `<span class="who"><span class="name">${escapeHtml(name)}</span>${status}</span>`
		+ `<span class="acts rel">${actions}</span></div>`;
}

/** The accounts of a card in one bordered list, headed by their count once there is more than one. */
function renderAccountList(rows: string[]): string {
	if (rows.length === 0) {
		return '';
	}
	const head = rows.length > 1 ? `<div class="alist-head"><span>Accounts</span><span class="num">${rows.length}</span></div>` : '';
	return `<div class="alist">${head}${rows.join('')}</div>`;
}

/** The card switch, which turns every account of the type on or off. */
function renderScopeSwitch(label: string, title: string, hook: string, checked: boolean, disabled = ''): string {
	return `<label class="scope" title="${escapeHtml(title)}">${icon('power')}${label}<input class="switch" type="checkbox" ${hook}${checked ? ' checked' : ''}${disabled}></label>`;
}

export function accountDisabled(agent: AgentCardState): string {
	return agent.install !== 'installed' || agent.busy ? ' disabled' : '';
}

function renderSignIn(agent: AgentCardState): string {
	if (agent.signedIn !== 'no') {
		return '';
	}
	return `<button class="btn signal" data-action="signIn" data-agent="${escapeHtml(agent.id)}"${accountDisabled(agent)}>Sign in</button>`;
}

/** The card's menu, which holds Uninstall for an installed agent the extension installed, and nothing else yet. */
function renderCardMenu(agent: AgentCardState): string {
	if (!agent.removable || agent.install !== 'installed') {
		return '';
	}
	return renderMore(agent.displayName, [
		`<button role="menuitem" data-action="uninstall" data-agent="${escapeHtml(agent.id)}"${agent.busy ? ' disabled' : ''}>Uninstall agent</button>`,
	]);
}

/** The page an agent asks the user to open to sign in, with a way to copy it and, when it ends in a code, a field for that code. */
function renderSignInSteps(agentId: string, prompt: { url: string; message: string; codeEntry?: boolean }): string {
	const id = escapeHtml(agentId);
	return `<div class="steps"><p class="caption">${escapeHtml(prompt.message)}</p>`
		+ `<p class="caption">Browser did not open? Paste this URL into any browser:</p>`
		+ `<div class="sign-in-url mono">${escapeHtml(prompt.url)}</div>`
		+ `<div class="row"><button class="btn sm" data-action="copySignInUrl" data-agent="${id}">${icon('copy')}Copy URL</button>`
		+ `<button class="btn sm" data-action="openSignInUrl" data-agent="${id}">Open in browser${icon('external')}</button></div>`
		+ (prompt.codeEntry
			? `<div class="row"><input class="field" type="text" aria-label="Sign-in code" placeholder="Paste the code here" data-code-input="true" data-agent="${id}" autocomplete="off" spellcheck="false">`
			+ `<button class="btn primary" data-action="submitSignInCode" data-agent="${id}">Submit code</button></div>`
			: '')
		+ `</div>`;
}

/** What an operation on an entry shows under it: its busy text, the sign-in page it waits for, and its error. */
function renderStatus(agent: AgentCardState, showError = true): string {
	const busy = agent.busy ? `<p class="caption">${escapeHtml(agent.busy)}</p>` : '';
	const error = showError && agent.error ? `<div class="error">${escapeHtml(agent.error)}</div>` : '';
	return busy + (agent.signInUrl ? renderSignInSteps(agent.id, agent.signInUrl) : '') + error;
}


/** The page-local state of the account controls, which a redraw must not lose. */
export interface AccountUi {
	/** Account ids whose Remove account was chosen once and now asks for confirmation. */
	readonly confirmRemove?: ReadonlySet<string>;
	/** The name typed in each type's add panel, by type id. */
	readonly nameDrafts?: ReadonlyMap<string, string>;
	/** The types whose add panel the user opened. */
	readonly addOpen?: ReadonlySet<string>;
	/** Account keys whose rename panel is open. */
	readonly renameOpen?: ReadonlySet<string>;
	/** The name typed in each open rename panel, by account key. */
	readonly renameDrafts?: ReadonlyMap<string, string>;
}

/** More extra accounts than this earns the note about the processes each one runs. */
const ACCOUNT_NOTE_THRESHOLD = 10;

/** A blank name is the default account, which the dashboard calls `Default`. */
function entryName(entry: AgentCardState): string {
	return entry.accountName?.trim() ? entry.accountName : 'Default';
}

/** The id an account gets from the name typed for it: the type id for a blank name, `<type>-<name>` after it. */
export function accountIdPreview(typeId: string, name: string): string {
	return prefixFor(typeId, name);
}

const MAX_EXAMPLE_IDS = 3;

/** The example ids an account's models get: its prefix and a few model values of its type. */
export function exampleIds(prefix: string, examples: readonly string[] | undefined): string[] {
	return examples?.length ? examples.slice(0, MAX_EXAMPLE_IDS).map(model => `${prefix}/${model}`) : [`${prefix}/<model>`];
}

/**
 * Why the name cannot be used for an account of a type, or `undefined`. It mirrors the server's own check.
 * `used` holds the names of the other accounts, and `hasDefault` says one of them is the default.
 */
export function accountNameProblem(name: string, used: readonly string[], typeName: string, hasDefault: boolean): string | undefined {
	const trimmed = name.trim();
	if (trimmed.length === 0) {
		return hasDefault ? `${typeName} already has a default account.` : undefined;
	}
	const shape = nameShapeProblem(trimmed);
	if (shape) {
		return shape;
	}
	const same = used.find(existing => existing.trim().toLowerCase() === trimmed.toLowerCase() || slugOf(existing) === slugOf(trimmed));
	return same === undefined ? undefined : `“${same}” is already used by another ${typeName} account.`;
}

/** The name check of a name panel: the error, when there is one to show, and the example ids. */
export interface NameCheck {
	readonly ids: string[];
	readonly problem: string | undefined;
	/** Set when a rename changes the prefix: the one that keeps working as an old id. */
	readonly oldPrefix?: string;
}

/** An empty name blocks the add but is not shown as an error. */
function shownProblem(check: NameCheck, name: string): string | undefined {
	return name.trim() ? check.problem : undefined;
}

/** The message under the name field, or nothing; it is the only part a screen reader announces. */
export function renderNameError(check: NameCheck, name: string): string {
	const problem = shownProblem(check, name);
	return problem ? `<p class="fld-error">${icon('info')}<span>${escapeHtml(problem)}</span></p>` : '';
}

/** The example ids of the account being named, and the note that its old ids keep working after a rename. */
export function renderNameIds(check: NameCheck): string {
	return (check.ids.length === 0 ? '' : '<p class="caption">Its models appear as</p>'
		+ `<div class="ids"><span class="eg">e.g.</span>${check.ids.map(id => `<code>${escapeHtml(id)}</code>`).join('')}</div>`)
		+ (check.oldPrefix ? `<p class="caption">Old ids keep working: <span class="mono">${escapeHtml(check.oldPrefix)}/</span></p>` : '');
}

/** The name field of a name panel, with what the page needs to check it again as it is typed. */
function renderNameField(options: { inputId: string; hook: string; name: string; check: NameCheck; checkId: string; blankHint: boolean; disabled?: string }): string {
	const { inputId, hook, name, check, checkId, blankHint, disabled = '' } = options;
	const invalid = shownProblem(check, name) ? ' aria-invalid="true"' : '';
	const key = escapeHtml(checkId);
	return `<div class="fld"><label for="${inputId}">Account name</label>`
		+ `<input class="field" id="${inputId}" type="text" ${hook} maxlength="${MAX_NAME_LENGTH}" autocomplete="off" spellcheck="false" aria-describedby="${key}-error" value="${escapeHtml(name)}"${invalid}${disabled}></div>`
		+ (blankHint ? '<p class="caption">Leave the name blank to make this the default account.</p>' : '')
		+ `<div class="name-check"><div class="name-error" id="${key}-error" data-name-error="${key}" aria-live="polite">${renderNameError(check, name)}</div>`
		+ `<div data-name-ids="${key}">${renderNameIds(check)}</div></div>`;
}

/** The added accounts of an agent type, the one on its own sign-in included. */
export function accountRowsOf(type: AgentCardState, extras: readonly AgentCardState[]): AgentCardState[] {
	return [...(type.added ? [type] : []), ...extras.filter(entry => entry.added)];
}

/** The names of the accounts that have one; the default account is counted by `hasDefaultAccount`. */
export function usedAccountNames(rows: readonly AgentCardState[]): string[] {
	return rows.map(entry => entry.accountName ?? '').filter(name => name.trim());
}

export function hasDefaultAccount(rows: readonly AgentCardState[]): boolean {
	return rows.some(entry => !(entry.accountName ?? '').trim());
}

/** The name check of one more account of an agent type, whose added accounts are `rows`. */
export function agentNameCheck(type: AgentCardState, rows: readonly AgentCardState[], name: string): NameCheck {
	return {
		ids: exampleIds(accountIdPreview(type.id, name), type.exampleModels),
		problem: accountNameProblem(name, usedAccountNames(rows), type.displayName, hasDefaultAccount(rows)),
	};
}

/** The name check of renaming `entry`, which is one of the added accounts `rows`; its own name does not count against it. */
export function agentRenameCheck(type: AgentCardState, entry: AgentCardState, rows: readonly AgentCardState[], name: string): NameCheck {
	const others = rows.filter(row => row.id !== entry.id);
	const prefix = prefixFor(type.id, name);
	return {
		ids: exampleIds(prefix, type.exampleModels),
		problem: accountNameProblem(name, usedAccountNames(others), type.displayName, hasDefaultAccount(others)),
		...(entry.prefix !== undefined && entry.prefix !== prefix ? { oldPrefix: entry.prefix } : {}),
	};
}

type CheckState = 'done' | 'now' | 'wait' | 'fail';

/** The two proofs an account needs, as a short checklist. */
function renderChecks(items: ReadonlyArray<readonly [CheckState, string]>): string {
	return `<ol class="checks">${items.map(([state, text]) => `<li class="${state}"><span class="mark ${state}">${state === 'done' ? icon('check') : state === 'fail' ? icon('close') : ''}</span>${escapeHtml(text)}</li>`).join('')}</ol>`;
}

/** The earlier prefixes of an account, each with the button that forgets it; `owner` is the attribute naming the account. */
function renderAliases(aliases: readonly string[], action: string, owner: string): string {
	if (aliases.length === 0) {
		return '';
	}
	const items = aliases.map(alias => `<span class="alias"><code>${escapeHtml(alias)}/</code>`
		+ `<button class="btn icon sm" data-action="${action}" ${owner} data-alias="${escapeHtml(alias)}" aria-label="Remove old prefix ${escapeHtml(alias)}/" title="Remove old prefix">${icon('close')}</button></span>`).join('');
	return `<div class="aliases"><span class="caption">Old ids</span>${items}</div>`;
}

/** Renaming an account: the name field with the ids it would give, then Save and Cancel. */
function renderRenamePanel(options: { key: string; owner: string; actions: { save: string; cancel: string }; draft: string; check: NameCheck; blankHint: boolean }): string {
	const { key, owner, actions, draft, check, blankHint } = options;
	const id = escapeHtml(key);
	return `<div class="add-acct" data-rename-panel="${id}">`
		+ `<div class="add-head"><h3>Rename account</h3></div>`
		+ renderNameField({ inputId: `rename-name-${id}`, hook: `data-rename-name="true" ${owner}`, name: draft, check, checkId: `rename:${key}`, blankHint })
		+ `<div class="row"><button class="btn primary" data-action="${actions.save}" ${owner}${check.problem ? ' disabled' : ''}>Save</button>`
		+ `<button class="btn" data-action="${actions.cancel}" ${owner}>Cancel</button></div>`
		+ `</div>`;
}

/** One account of an agent: its switch, sign-in state, usage, and the menu that signs it in again, renames it or removes it. */
function renderAccountRow(entry: AgentCardState, type: AgentCardState, rows: readonly AgentCardState[], agentOn: boolean, ui: AccountUi): string {
	const id = escapeHtml(entry.id);
	const name = entryName(entry);
	const disabled = accountDisabled(entry);
	const refresh = entry.usage.status === 'unsupported' ? '' : renderRefresh('refreshUsage', `data-agent="${id}"`, 'Refresh usage');
	const menu = renderMore(name, [
		`<button role="menuitem" data-action="signIn" data-agent="${id}"${disabled}>Sign in again</button>`,
		`<button role="menuitem" data-action="openRenameAccount" data-agent="${id}"${entry.busy ? ' disabled' : ''}>Rename</button>`,
		`<button role="menuitem" data-action="removeAccount" data-agent="${id}"${entry.busy ? ' disabled' : ''}>Remove account</button>`,
	]);
	const rename = ui.renameOpen?.has(entry.id)
		? renderRenamePanel({
			key: entry.id,
			owner: `data-agent="${id}"`,
			actions: { save: 'saveRenameAccount', cancel: 'cancelRenameAccount' },
			draft: ui.renameDrafts?.get(entry.id) ?? entry.accountName ?? '',
			check: agentRenameCheck(type, entry, rows, ui.renameDrafts?.get(entry.id) ?? entry.accountName ?? ''),
			blankHint: !hasDefaultAccount(rows.filter(row => row.id !== entry.id)),
		})
		: '';
	const confirm = ui.confirmRemove?.has(entry.id)
		? `<p class="caption">Remove ${escapeHtml(name)}? ${entry.accountOf !== undefined ? 'Its sign-in and saved chats are deleted.' : 'Its saved chats are deleted; the agent\'s own sign-in stays on this computer.'}</p>`
			+ `<div class="row"><button class="btn" data-action="confirmRemoveAccount" data-agent="${id}"${entry.busy ? ' disabled' : ''}>Yes, remove</button>`
			+ `<button class="btn" data-action="cancelRemoveAccount" data-agent="${id}">Keep</button></div>`
		: '';
	const signIn = renderSignIn(entry);
	return `<div class="acct" data-account="${id}" tabindex="-1">`
		+ renderAccountLineOf({ name, hook: `data-action="setEnabled" data-agent="${id}"`, enabled: entry.enabled, status: accountStatus(entry, agentOn), actions: refresh + menu })
		// The type entry's error comes from adding or removing an account, so the card shows it.
		+ renderStatus(entry, entry.accountOf !== undefined)
		+ (signIn ? `<div class="row">${signIn}</div>` : '')
		+ renderAliases(entry.aliases ?? [], 'removeAccountAlias', `data-agent="${id}"`)
		+ renderUsage(entry)
		+ rename
		+ confirm
		+ `</div>`;
}

/** Adding an account: the name and the sign-in, then the two proofs while they run, or why it ended without one. */
function renderAddAccountPanel(type: AgentCardState, rows: readonly AgentCardState[], ui: AccountUi): string {
	const id = escapeHtml(type.id);
	const adding = type.adding;
	if (adding && adding.step !== 'failed') {
		const signedIn = adding.step === 'usage';
		return `<div class="add-acct" data-add-account="${id}">`
			+ `<div class="add-head"><h3>Adding ${escapeHtml(adding.name)}</h3><button class="btn sm" data-action="cancelAddAccount" data-agent="${id}">Cancel</button></div>`
			+ renderChecks([
				[signedIn ? 'done' : 'now', signedIn ? 'Signed in' : 'Waiting for you to sign in...'],
				[signedIn ? 'now' : 'wait', signedIn ? 'Reading usage...' : 'Read usage'],
			])
			+ (adding.signInUrl ? renderSignInSteps(adding.accountId, adding.signInUrl) : '')
			+ `</div>`;
	}
	const failed = adding?.step === 'failed';
	const draft = ui.nameDrafts?.get(type.id) ?? adding?.name ?? '';
	const check = agentNameCheck(type, rows, draft);
	const blocked = accountDisabled(type) || (check.problem ? ' disabled' : '');
	return `<div class="add-acct" data-add-account="${id}">`
		+ `<div class="add-head"><h3>${failed ? `Adding ${escapeHtml(adding!.name)}` : 'Add account'}</h3>`
		+ `<button class="btn icon sm" data-action="${failed ? 'cancelAddAccount' : 'closeAddAccount'}" data-agent="${id}" aria-label="Stop adding an account">${icon('close')}</button></div>`
		+ (failed ? renderChecks([['fail', 'Not added']]) + `<p class="caption">${escapeHtml(adding!.message ?? 'The account was not added.')} No account was added.</p>` : '')
		+ renderNameField({ inputId: `new-account-name-${id}`, hook: `data-account-name="true" data-agent="${id}"`, name: draft, check, checkId: `agent:${type.id}`, blankHint: !hasDefaultAccount(rows) })
		+ `<div class="row"><button class="btn primary" data-action="addAccount" data-agent="${id}"${blocked}>${failed ? 'Try again' : 'Sign in'}${icon('external')}</button></div>`
		+ `<p class="caption">The account is added once you finish signing in and its usage loads.</p>`
		+ `</div>`;
}

/**
 * One card per agent type with a row for each account that was added, the first one
 * included. A card with none says so, and its Add account is the thing that needs the user.
 * Its settings live in the Settings view, not here.
 */
function renderAgentCard(type: AgentCardState, extras: AgentCardState[], ui: AccountUi): string {
	const id = escapeHtml(type.id);
	const rows = accountRowsOf(type, extras);
	const installed = type.install === 'installed';
	const panelOpen = installed && (type.adding !== undefined || ui.addOpen?.has(type.id) === true);
	const toggle = rows.length > 0
		? renderScopeSwitch('Agent', `Turns every account of ${type.displayName} on or off`, `data-action="setAccountsEnabled" data-agent="${id}"`, type.accountsEnabled !== false)
		: '';
	const empty = installed && rows.length === 0 && !panelOpen
		? `<div class="no-acct"><p>No account yet.</p><p class="caption">Sign in to use your ${escapeHtml(type.displayName)} plan here.</p></div>`
		: '';
	const add = installed && !panelOpen && type.canAddAccount !== false
		? `<button class="btn${rows.length === 0 ? ' signal' : ''}" data-action="openAddAccount" data-agent="${id}"${type.busy ? ' disabled' : ''}>${icon('plus')}Add account</button>`
		: '';
	const menu = renderCardMenu(type);
	const crowded = extras.length > ACCOUNT_NOTE_THRESHOLD
		? '<p class="caption">Each account runs its own processes, so many accounts use more memory.</p>'
		: '';
	return `<section class="panel" data-agent="${id}" tabindex="-1">`
		+ `<div class="panel-head"><h2 class="name">${escapeHtml(type.displayName)}</h2>${menu ? `<span class="acts rel">${toggle}${menu}</span>` : toggle}</div>`
		+ renderInstallProgress(type)
		+ (type.install === 'not-installed' ? '<p class="plan">Not installed</p>' : '')
		+ (type.error ? `<div class="error">${escapeHtml(type.error)}</div>` : '')
		+ empty
		+ renderAccountList(rows.map(row => renderAccountRow(row, type, rows, type.accountsEnabled !== false, ui)))
		+ crowded
		+ (panelOpen ? renderAddAccountPanel(type, rows, ui) : '')
		+ `<div class="foot card-foot"><span class="acts">${renderInstallButton(type)}${add}</span></div>`
		+ `</section>`;
}

/** The views of the page. Usage is drawn only when the host keeps a history; the others always are. */
export type PageView = 'agents' | 'usage' | 'settings' | 'docs';

/** What this host can fill: renaming models needs a Models surface, the chart a usage history, the port a server that describes itself, the tools an agent host. */
export interface PageViews {
	readonly models: boolean;
	readonly usage: boolean;
	readonly server?: boolean;
	readonly agentHost?: boolean;
}

export function renderNav(view: PageView, available: PageViews = { models: true, usage: false }): string {
	const actions: Record<PageView, string> = { agents: 'showAgents', usage: 'showUsage', settings: 'showSettings', docs: 'showDocs' };
	const tab = (target: PageView, label: string): string =>
		`<button data-action="${actions[target]}"${view === target ? ' aria-current="page"' : ''}>${label}</button>`;
	const tabs = [
		tab('agents', 'Agents'),
		...(available.usage ? [tab('usage', 'Usage')] : []),
		tab('settings', 'Settings'),
		tab('docs', 'Docs'),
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
	const button = item.kind === 'install' || item.kind === 'update'
		? `<button class="btn signal" data-action="install" data-agent="${id}"${busy ? ' disabled' : ''}>${item.kind === 'update' ? 'Update' : 'Install'}</button>`
		: item.kind === 'signIn'
		? `<button class="btn signal" data-action="signIn" data-agent="${id}"${busy ? ' disabled' : ''}>Sign in</button>`
		: item.kind === 'addAccount'
			? `<button class="btn signal" data-action="openAddAccount" data-agent="${id}">Add account</button>`
			: item.kind === 'newApps'
				? `<button class="btn signal" data-action="showAgentHost">Review</button>`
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
/** The server's own panels of Settings → Server: the port, which applies after a restart, and the restart itself. */
export function renderServerPanels(server: ServerView, draftPort: string | undefined, error?: string): string {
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
	return `<div class="grid-2">${address}${port}${restart}</div>`;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The time of day an account's apps were found, in the page's own clock. */
function timeOfDay(epochMs: number): string {
	const date = new Date(epochMs);
	return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * One group of tools. A row with tool names has an arrow that opens them under the row; `key` names the row
 * in the page's set of open rows, and `open` says whether it is in it.
 */
function renderToolRow(row: { key: string; open: boolean; label: string; names?: readonly string[]; count: string; tag?: string; isNew?: boolean; switchAttributes?: string; on?: boolean; disabled?: boolean }): string {
	const hasNames = row.names !== undefined && row.names.length > 0;
	const expand = hasNames
		? `<button class="tool-expand" data-action="toggleToolNames" data-key="${escapeHtml(row.key)}" aria-expanded="${row.open}" aria-label="${row.open ? 'Hide' : 'Show'} the tools of ${escapeHtml(row.label)}">${icon('chevron')}</button>`
		: '<span class="tool-expand-space"></span>';
	const tag = row.isNew ? '<span class="tag new">New</span>' : row.tag ? `<span class="tag">${escapeHtml(row.tag)}</span>` : `<span class="tool-count">${escapeHtml(row.count)}</span>`;
	const toggle = row.on === undefined
		? ''
		: `<button class="tool-switch" role="switch" aria-checked="${row.on}" aria-label="${escapeHtml(row.label)}"${row.disabled ? ' disabled' : ` ${row.switchAttributes ?? ''}`}></button>`;
	const names = hasNames && row.open ? `<div class="tool-names">${row.names!.map(name => `<code>${escapeHtml(name)}</code>`).join('')}</div>` : '';
	return `<div class="tool-row">${expand}<div class="tool-name"><span>${escapeHtml(row.label)}</span></div>${tag}${toggle}</div>${names}`;
}

function renderToolGroupHead(label: string, on?: number, total?: number): string {
	return `<div class="tool-ghead"><b>${escapeHtml(label)}</b>${on === undefined ? '' : `<span>${on} of ${total} on</span>`}</div>`;
}

function renderToolPanel(panel: ToolPanelView, open: ReadonlySet<string>): string {
	const account = escapeHtml(panel.accountId);
	const row = (kind: 'group' | 'hub' | 'app', id: string): { key: string; open: boolean } => {
		const key = `${panel.accountId}:${kind}:${id}`;
		return { key, open: open.has(key) };
	};
	const found = [panel.foundAt, panel.toolsFoundAt].filter((time): time is number => time !== undefined);
	const meta = [panel.total === undefined ? undefined : plural(panel.total, 'tool'), found.length === 0 ? undefined : `found ${timeOfDay(Math.max(...found))}`]
		.filter(Boolean).join(' · ');
	const look = panel.scans
		? `<button class="btn sm" data-action="rescanApps" data-account="${account}"${panel.scanning || panel.listing ? ' disabled' : ''}>${icon('refresh')}Look again</button>`
		: '';
	const listingNote = panel.listing
		? '<p class="caption">Listing tools…</p>'
		: panel.toolsError ? `<p class="caption">${escapeHtml(panel.toolsError)}</p>` : '';
	const switchable = panel.groups.filter(group => group.state !== 'readOnly');
	const builtIn = panel.groups.length === 0 ? '' : `<div class="tool-group">${renderToolGroupHead('Built in', switchable.length > 0 ? switchable.filter(group => group.on).length : undefined, switchable.length)}`
		+ panel.groups.map(group => renderToolRow({
			...row('group', group.id),
			label: group.label,
			names: group.names,
			count: String(group.names.length),
			...(group.state === 'required' ? { tag: 'Required' } : {}),
			...(group.state === 'readOnly' ? {} : {
				on: group.on,
				disabled: group.state === 'required',
				switchAttributes: `data-action="setToolGroup" data-account="${account}" data-group="${escapeHtml(group.id)}" data-on="${!group.on}"`,
			}),
		})).join('') + listingNote + '</div>';
	const hubSwitchable = panel.hubGroups.filter(group => group.state === 'switchable');
	const hub = panel.hubGroups.length === 0
		? ''
		: `<div class="tool-group">${renderToolGroupHead('ACP Hub', hubSwitchable.filter(group => group.on).length, hubSwitchable.length)}`
			+ panel.hubGroups.map(group => renderToolRow({
				...row('hub', group.id),
				label: group.label,
				names: group.names,
				count: String(group.names.length),
				on: group.on,
				...(group.state === 'required'
					? { tag: 'Required', disabled: true }
					: { switchAttributes: `data-action="setHubGroup" data-account="${account}" data-group="${escapeHtml(group.id)}" data-on="${!group.on}"` }),
			})).join('') + '</div>';
	const items = panel.apps?.items ?? [];
	const appsNote = panel.scanning
		? '<p class="caption">Looking for apps…</p>'
		: panel.scanError ? `<p class="caption">${escapeHtml(panel.scanError)}</p>` : '';
	const apps = items.length > 0 || appsNote
		? `<div class="tool-group">${renderToolGroupHead(panel.apps?.label ?? 'Apps from your account', items.length > 0 ? items.filter(item => item.on).length : undefined, items.length)}`
			+ items.map(item => renderToolRow({
				...row('app', item.id),
				label: item.name,
				names: item.names,
				count: String(item.tools),
				isNew: item.isNew,
				on: item.on,
				switchAttributes: `data-action="setToolApp" data-account="${account}" data-app="${escapeHtml(item.id)}" data-on="${!item.on}"`,
			})).join('')
			+ appsNote + '</div>'
		: '';
	const readOnly = switchable.length === 0 && items.length === 0 && hubSwitchable.length === 0
		? `<p class="caption">This agent’s tools can’t be switched off yet.</p>`
		: '';
	const off = readOnly ? '' : panel.offCount === 0 ? 'Nothing is off. ' : `${plural(panel.offCount, 'tool')} off. `;
	return `<article class="panel tools-panel"><div class="panel-head"><h2>${escapeHtml(panel.title)}</h2>`
		+ (meta ? `<span class="subtitle">${escapeHtml(meta)}</span>` : '') + look + `</div>`
		+ `${builtIn}${hub}${apps}${readOnly}`
		+ `<p class="caption tool-foot">${off}Tools your client sends are chosen in the client.</p></article>`;
}

/**
 * The panels of Settings → Agent host: each account's agent tools, with a switch for every group that can be
 * switched off. `open` holds the rows whose tool names are shown.
 */
export function renderAgentHostPanels(view: AgentHostToolsView, open: ReadonlySet<string> = new Set()): string {
	return `<div class="tools-grid">${view.panels.map(panel => renderToolPanel(panel, open)).join('')}</div>`;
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
			// The id a client sends, the same one the server lists.
			const fullId = escapeHtml(`${agent.agentId}/${model.value}`);
			const modelId = `<span class="sub mono" title="${fullId}">${fullId}</span>`;
			return open
				? `<li class="editing">${nameInput(`name of ${model.default}`, `data-models="model" data-agent="${id}" data-model="${escapeHtml(model.value)}"`, model.name, model.default)}${modelId}</li>`
				: `<li><span class="nm">${nameText(model.name, model.default)}</span>${modelId}`
					+ `<button class="cp" type="button" data-action="copyModelId" data-id="${fullId}" aria-label="Copy ${fullId}" title="Copy ${fullId}">${icon('copy')}</button></li>`;
		}).join('');
		const table = agent.models.length === 0 ? '' : `<ul class="models">${rows}</ul>`;
		const count = agent.models.length === 0 ? '' : `<span class="count">${agent.models.length} ${agent.models.length === 1 ? 'model' : 'models'}</span>`;
		const head = open
			? `<div class="group-head">${nameInput('provider name', `data-models="provider" data-agent="${id}"`, agent.provider.name, agent.provider.default)}`
				+ `<span class="acts"><button class="btn sm" data-action="cancelNames" data-agent="${id}">Cancel</button><button class="btn primary sm" data-action="saveNames" data-agent="${id}">Save</button></span></div>`
			: `<div class="group-head"><div class="group-title"><h2 class="name">${nameText(agent.provider.name, agent.provider.default)}</h2><span class="pfx mono">${id}/</span>${count}</div>`
				+ `<span class="acts"><button class="btn sm" data-action="editNames" data-agent="${id}" aria-label="Rename ${escapeHtml(agent.provider.name)} and its models">Rename</button>${refresh}</span></div>`;
		return `<section class="panel group" data-agent="${id}" tabindex="-1">${head}${table}${empty}</section>`;
	}).join('');
	return `<div class="page-head"><div><h2>Models</h2><p class="subtitle">Rename changes the names in model pickers; ids stay fixed.</p></div></div>`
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
	/** Types whose add panel the user opened. */
	readonly addOpen?: ReadonlySet<string>;
	readonly addDrafts?: ReadonlyMap<string, string>;
	/** Provider ids whose rename panel is open. */
	readonly renameOpen?: ReadonlySet<string>;
	/** The label typed in each open rename panel, by provider id. */
	readonly renameDrafts?: ReadonlyMap<string, string>;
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

/** The id an account of the type gets from the name typed for it: the bare prefix for a blank name, `<prefix>-<name>` after it. */
export function providerIdPreview(idPrefix: string, name: string): string {
	return prefixFor(idPrefix, name);
}

/** The names of the accounts of a provider type that have one; the default account is counted by `hasDefaultProvider`. */
export function usedProviderNames(accounts: readonly ProviderCardState[]): string[] {
	return accounts.map(account => account.label).filter(label => label.trim());
}

export function hasDefaultProvider(accounts: readonly ProviderCardState[]): boolean {
	return accounts.some(account => !account.label.trim());
}

/** The name check of one more account of a provider type, whose accounts are `accounts`; a type without an id prefix shows no ids. */
export function providerNameCheck(type: ProviderTypeView, accounts: readonly ProviderCardState[], name: string): NameCheck {
	return {
		ids: type.idPrefix ? exampleIds(providerIdPreview(type.idPrefix, name), type.exampleModels) : [],
		problem: accountNameProblem(name, usedProviderNames(accounts), type.displayName, hasDefaultProvider(accounts)),
	};
}

/** The name check of renaming `account`, which is one of `accounts`; its own label does not count against it. */
export function providerRenameCheck(type: ProviderTypeView, account: ProviderCardState, accounts: readonly ProviderCardState[], name: string): NameCheck {
	const others = accounts.filter(item => item.id !== account.id);
	const prefix = type.idPrefix ? providerIdPreview(type.idPrefix, name) : undefined;
	return {
		ids: prefix ? exampleIds(prefix, type.exampleModels) : [],
		problem: accountNameProblem(name, usedProviderNames(others), type.displayName, hasDefaultProvider(others)),
		...(prefix !== undefined && prefix !== account.prefix ? { oldPrefix: account.prefix } : {}),
	};
}

/** Adding an account of a provider type: the name and the key, then the two proofs while they run, or why it ended without one. */
function renderProviderAdd(type: ProviderTypeView, ui: ProviderUi, accounts: readonly ProviderCardState[]): string {
	const id = escapeHtml(type.type);
	const adding = type.adding;
	if (adding && adding.step !== 'failed') {
		const accepted = adding.step === 'usage';
		return `<div class="add-acct" data-provider-add-panel="${id}">`
			+ `<div class="add-head"><h3>Adding ${escapeHtml(adding.name)}</h3></div>`
			+ renderChecks([
				[accepted ? 'done' : 'now', accepted ? 'Key accepted' : 'Checking the key...'],
				[accepted ? 'now' : 'wait', accepted ? 'Reading usage...' : 'Read usage'],
			])
			+ `</div>`;
	}
	const failed = adding?.step === 'failed';
	const name = ui.addDrafts?.get(type.type) ?? adding?.name ?? '';
	const disabled = ui.pendingAdds?.has(type.type) ? ' disabled' : '';
	const placeholder = type.keyPrefix ? ` placeholder="${escapeHtml(type.keyPrefix)}..."` : '';
	const check = providerNameCheck(type, accounts, name);
	return `<div class="add-acct" data-provider-add-panel="${id}">`
		+ `<div class="add-head"><h3>${failed ? `Adding ${escapeHtml(adding!.name)}` : 'Add account'}</h3>`
		+ `<button class="btn icon sm" data-action="cancelProviderAdd" data-provider-type="${id}" aria-label="Stop adding an account">${icon('close')}</button></div>`
		+ (failed ? renderChecks([['fail', 'Not added']]) + `<p class="caption">${escapeHtml(adding!.message ?? 'The account was not added.')} No account was added.</p>` : '')
		+ renderNameField({ inputId: `provider-add-label-${id}`, hook: `data-provider-add="label" data-provider-type="${id}"`, name, check, checkId: `provider:${type.type}`, blankHint: !hasDefaultProvider(accounts), disabled })
		+ `<div class="fld"><label for="provider-add-key-${id}">API key</label><input class="field" id="provider-add-key-${id}" type="password" data-provider-add="key" data-provider-type="${id}" autocomplete="off" spellcheck="false"${placeholder}${disabled}></div>`
		+ `<div class="row"><button class="btn primary" data-action="addProvider" data-provider-type="${id}"${disabled || (check.problem ? ' disabled' : '')}>${failed ? 'Try again' : 'Add account'}</button>${renderProviderHelp(type)}</div>`
		+ `<p class="caption">The account is added once the key is accepted and its usage loads.</p>`
		+ `</div>`;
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

/** One account of a provider type: its switch, key status, usage, and the menu that replaces its key or removes it. */
function renderProviderAccount(provider: ProviderCardState, ui: ProviderUi, type: ProviderTypeView, accounts: readonly ProviderCardState[]): string {
	const id = escapeHtml(provider.id);
	const disabled = provider.busy ? ' disabled' : '';
	const name = provider.label || 'Default';
	const { usage } = provider;
	const hasMeters = usage.status !== 'unsupported';
	const meters = !hasMeters && usage.windows.length === 0 && !usage.cacheMisses ? '' : usage.windows.map(renderWindow).join('')
		+ (usage.cacheMisses ? renderCacheMisses(usage.cacheMisses) : '')
		+ (usage.status === 'loading' ? '<p class="caption">Loading usage...</p>' : '')
		+ (usage.note ? `<p class="caption">${escapeHtml(usage.note)}</p>` : '')
		+ (usage.error ? `<div class="error">${escapeHtml(usage.error)}</div>` : '');
	const refreshUsage = hasMeters ? renderRefresh('refreshProviderUsage', `data-provider="${id}"`, 'Refresh usage') : '';
	const keyText = provider.hasKey ? KEY_STATUS_TEXT[provider.keyStatus] : 'API key needed';
	const confirm = ui.confirmRemove?.has(provider.id)
		? `<p class="caption">Remove ${escapeHtml(name)}? Its key and saved model list are deleted.</p>`
			+ `<div class="row"><button class="btn" data-action="confirmRemoveProvider" data-provider="${id}"${disabled}>Yes, remove</button>`
			+ `<button class="btn" data-action="cancelRemoveProvider" data-provider="${id}">Keep</button></div>`
		: '';
	const status = provider.enabled
		? `<span class="st${provider.hasKey && provider.keyStatus !== 'rejected' ? '' : ' needs'}">${escapeHtml(keyText)}${provider.hasKey ? ` · ${provider.modelCount} models` : ''}</span>`
		: '<span class="st">Off</span>';
	const menu = renderMore(name, [
		`<button role="menuitem" data-action="showProviderKey" data-provider="${id}"${disabled}>Replace API key</button>`,
		`<button role="menuitem" data-action="openRenameProvider" data-provider="${id}"${disabled}>Rename</button>`,
		`<button role="menuitem" data-action="removeProvider" data-provider="${id}"${disabled}>Remove account</button>`,
	]);
	const draft = ui.renameDrafts?.get(provider.id) ?? provider.label;
	const rename = ui.renameOpen?.has(provider.id)
		? renderRenamePanel({
			key: provider.id,
			owner: `data-provider="${id}"`,
			actions: { save: 'saveRenameProvider', cancel: 'cancelRenameProvider' },
			draft,
			check: providerRenameCheck(type, provider, accounts, draft),
			blankHint: !hasDefaultProvider(accounts.filter(account => account.id !== provider.id)),
		})
		: '';
	return `<div class="acct" data-provider-account="${id}" tabindex="-1">`
		+ renderAccountLineOf({ name, hook: `data-action="setProviderEnabled" data-provider="${id}"`, enabled: provider.enabled, disabled, status, actions: refreshUsage + menu })
		+ renderProviderKey(provider, ui, type)
		+ renderAliases(provider.aliases, 'removeProviderAlias', `data-provider="${id}"`)
		+ (provider.busy ? `<p class="caption">${escapeHtml(provider.busy)}</p>` : '')
		+ (provider.error ? `<div class="error">${escapeHtml(provider.error)}</div>` : '')
		+ meters
		+ rename
		+ confirm
		+ `</div>`;
}

/**
 * One card per provider type with a row for each account. A card with none says so, and its
 * Add account is the thing that needs the user.
 */
function renderProviderGroup(type: ProviderTypeView, accounts: ProviderCardState[], ui: ProviderUi): string {
	const id = escapeHtml(type.type);
	const first = accounts[0];
	const open = ui.openSettings?.has(type.type) === true;
	const busy = accounts.some(account => account.busy) ? ' disabled' : '';
	const enabled = accounts.some(account => account.enabled);
	const panelOpen = type.adding !== undefined || ui.addOpen?.has(type.type) === true || (accounts.length === 0 && ui.adding?.has(type.type) === true);
	const settings = first && open
		? `<div class="drawer"><h3>Shared</h3><p class="caption">Saving the URL or headers applies to all accounts.</p>`
			+ (accounts.some(account => account.baseUrl !== first.baseUrl || JSON.stringify(Object.entries(account.headers).sort()) !== JSON.stringify(Object.entries(first.headers).sort()))
				? '<p class="caption">Accounts currently use different connection settings. The fields show the first account; saving replaces that setting for all accounts.</p>' : '')
			+ renderProviderConnection(first, ui) + `</div>` : '';
	const empty = accounts.length === 0 && !panelOpen
		? `<div class="no-acct"><p>No account yet.</p><p class="caption">Add a key to use ${escapeHtml(type.displayName)} models here.</p></div>`
		: '';
	const add = panelOpen ? '' : `<button class="btn${accounts.length === 0 ? ' signal' : ''}" data-action="openProviderAdd" data-provider-type="${id}"${busy}>${icon('plus')}Add account</button>`;
	const refresh = first ? `<button class="btn" data-action="refreshProviderTypeModels" data-provider-type="${id}"${busy}>${icon('refresh')}Refresh models</button>` : '';
	const settingsButton = first
		? `<button class="btn" data-action="toggleProviderSettings" data-provider-type="${id}" aria-label="Settings for ${escapeHtml(type.displayName)}" aria-expanded="${open}">${icon('settings')}Settings</button>`
		: '';
	return `<section class="panel" data-provider-card="${escapeHtml(first?.id ?? type.type)}" tabindex="-1">`
		+ `<div class="panel-head"><h2 class="name">${escapeHtml(type.displayName)}</h2>`
		+ (first ? renderScopeSwitch('Provider', `Turns every account of ${type.displayName} on or off`, `data-action="setProviderTypeEnabled" data-provider-type="${id}"`, enabled, busy) : '') + `</div>`
		+ empty
		+ renderAccountList(accounts.map(account => renderProviderAccount(account, ui, type, accounts)))
		+ (panelOpen ? renderProviderAdd(type, ui, accounts) : '')
		+ `<div class="foot card-foot"><span class="acts">${add}${refresh}</span><span class="acts">${settingsButton}</span></div>`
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
	const shown = (type: ProviderTypeView): boolean => providers.some(provider => provider.type === type.type) || ui.adding?.has(type.type) === true || type.adding !== undefined;
	const available = types.filter(type => !shown(type));
	const choices = available.map(type => `<button role="menuitem" data-action="selectProviderType" data-provider-type="${escapeHtml(type.type)}">${escapeHtml(type.displayName)}</button>`).join('');
	const add = choices ? `<details class="menu-anchor"><summary class="btn">${icon('plus')}Add API Key provider</summary><div class="menu" role="menu">${choices}</div></details>` : '';
	const cards = [...groups.values()].filter(shown)
		.map(type => renderProviderGroup(type, providers.filter(provider => provider.type === type.type), ui)).join('');
	const ready = providers.filter(provider => provider.enabled && provider.hasKey && provider.keyStatus !== 'rejected').length;
	const needsKey = providers.filter(provider => provider.enabled && (!provider.hasKey || provider.keyStatus === 'rejected')).length + (ui.adding?.size ?? 0);
	return `<div class="provider-section"><div class="page-head"><div><h1>API Key providers</h1><p class="subtitle">${ready} ready${needsKey ? ` · ${needsKey} needs a key` : ''}</p></div>${add}</div>`
		+ (ui.notice ? `<div class="error" role="status">${escapeHtml(ui.notice)}</div>` : '')
		+ (cards ? `<div class="grid-2">${cards}</div>` : '<p class="empty">Add an API Key provider to use a model API with your own key.</p>') + `</div>`;
}

/** The restored-chat settings (`resume.*`); full detail has no limits, so the two limit fields are off then. */
export function renderRestoredChatFields(settings: readonly SettingView[]): string {
	const full = settings.some(setting => setting.key === 'resume.transcriptDetail' && setting.value === 'full');
	return settings.map(setting => renderSetting(undefined, setting, full && (setting.key === 'resume.transcriptMaxCharacters' || setting.key === 'resume.transcriptMaxToolResultCharacters'))).join('');
}

export function renderCards(agents: AgentCardState[], accountUi: AccountUi = {}): string {
	// An extra account is a row inside its type's card, never a card or an entry of Add agent.
	const types = agents.filter(agent => agent.accountOf === undefined);
	const cards = types.filter(agent => agent.visible)
		.map(agent => renderAgentCard(agent, agents.filter(item => item.accountOf === agent.id), accountUi)).join('');
	const available = types.filter(agent => !agent.visible);
	const choices = available.map(agent => `<button role="menuitem" data-action="addAgent" data-agent="${escapeHtml(agent.id)}">${escapeHtml(agent.displayName)}</button>`).join('');
	const addAgent = available.length
		? `<details class="menu-anchor add-agent"><summary class="btn">${icon('plus')}Add ACP agent</summary><div class="menu" role="menu">${choices}</div></details>`
		: '';
	const { ready, needsSignIn, needsAccount } = readyCountOf(agents);
	const subtitle = `${ready} ready${needsSignIn > 0 ? ` · ${needsSignIn} needs sign-in` : ''}${needsAccount > 0 ? ` · ${needsAccount} without an account` : ''}`;
	return `<div class="page-head"><div><h1>ACP agents</h1><p class="subtitle">${subtitle}</p></div><span class="acts">${addAgent}</span></div>`
		+ (cards ? `<div class="grid-2">${cards}</div>` : '');
}
