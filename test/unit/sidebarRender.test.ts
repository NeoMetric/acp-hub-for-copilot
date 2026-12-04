/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { AgentCardState, AgentHostToolsView, ControlAction, ControlState, ToolPanelView } from '../../src/ui/messages';
import { attentionOf } from '../../src/ui/attention';
import { mountPage } from '../../src/ui/page';
import type { ControlTransport } from '../../src/ui/transport';
import { renderDocsView } from '../../src/ui/docs';
import { renderAgentHostPanels, renderAttention, renderCards, renderNav, renderServerDown, renderServerHeader, renderServerPanels, renderSetting, renderUsageView } from '../../src/ui/render';
import type { ServerView, UsageHistoryView } from '../../src/ui/messages';

function card(overrides: Partial<AgentCardState> = {}): AgentCardState {
	return {
		id: 'one',
		displayName: 'Agent One',
		vendor: 'one',
		install: 'installed',
		removable: true,
		signedIn: 'yes',
		enabled: true,
		visible: true,
		added: true,
		settings: [],
		usage: { status: 'unsupported', windows: [] },
		...overrides,
	};
}


const SERVER: ServerView = { port: 8791, savedPort: 8791, url: 'http://127.0.0.1:8791/?token=abc', portFromEnv: false, alive: true };

describe('managed runtime notices', () => {
	it('uses one operation for banner and card updates and escapes the target version', () => {
		const outdated = card({ installAction: { kind: 'update', version: '2<3' } });
		const banner = renderAttention(attentionOf([outdated]));
		expect(banner).toContain('data-action="install" data-agent="one"');
		expect(banner).toContain('>Update</button>');
		expect(banner).toContain('2&lt;3');
		expect(renderCards([outdated])).toContain('>Update 2&lt;3</button>');
	});
	it('shows install for an available runtime, but not for externally managed commands', () => {
		expect(renderCards([card({ install: 'not-installed', installAction: { kind: 'install', version: '1' } })])).toContain('>Install 1</button>');
		expect(renderCards([card({ install: 'not-installed', removable: false })])).not.toContain('data-action="install"');
	});
});

describe('the page nav', () => {
	const labelsOf = (nav: string) => [...nav.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1]);

	it('offers Agents, Usage, Settings and Docs, in that order', () => {
		const nav = renderNav('agents', { models: true, usage: true, server: true, agentHost: true });
		expect(labelsOf(nav)).toEqual(['Agents', 'Usage', 'Settings', 'Docs']);
		expect(nav).toContain('data-action="showSettings"');
		expect(nav).not.toMatch(/showModels|showAgentHost|showServer/);
	});

	it('offers Settings even when the host fills no other view', () => {
		expect(labelsOf(renderNav('agents', { models: false, usage: false }))).toEqual(['Agents', 'Settings', 'Docs']);
	});

	it('marks the view being shown as pressed', () => {
		expect(renderNav('docs', { models: false, usage: false })).toMatch(/aria-current="page">Docs</);
		expect(renderNav('settings', { models: false, usage: false, server: true })).toMatch(/aria-current="page">Settings</);
	});
});

describe('the Agent host view', () => {
	const codex: ToolPanelView = {
		accountId: 'codex',
		title: 'Codex',
		total: 41,
		foundAt: new Date(2026, 11, 2, 17, 58).getTime(),
		scans: true,
		scanning: false,
		groups: [
			{ id: 'shell', label: 'Shell and files', names: ['exec_command', 'apply_patch'], state: 'required', on: true },
			{ id: 'view_image', label: 'Image viewer', names: ['view_image'], state: 'switchable', on: true },
			{ id: 'sleep', label: 'Sleep', names: ['sleep'], state: 'switchable', on: false },
		],
		apps: { label: 'Apps from your ChatGPT account', items: [
			{ id: 'github', name: 'GitHub', tools: 38, names: ['github.open_pr', 'github.comment'], on: true, isNew: false },
			{ id: 'pets', name: 'Pets', tools: 11, names: [], on: false, isNew: true },
		] },
		hubGroups: [],
		offCount: 12,
	};
	const google: ToolPanelView = {
		accountId: 'google',
		title: 'Antigravity',
		scans: false,
		scanning: false,
		groups: [{ id: 'files', label: 'Files', names: ['read_file', 'edit_file'], state: 'readOnly', on: true }],
		hubGroups: [],
		offCount: 0,
	};
	const switches = (html: string) => [...html.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map(match => match[0]);

	it('shows a panel with a switch per switchable group, and a required one that stays on', () => {
		const html = renderAgentHostPanels({ panels: [codex] });
		const found = switches(html);
		const of = (label: string) => found.find(item => item.includes(`aria-label="${label}"`))!;
		expect(of('Image viewer')).toContain('aria-checked="true"');
		expect(of('Image viewer')).toContain('data-action="setToolGroup"');
		expect(of('Image viewer')).not.toContain('disabled');
		expect(of('Sleep')).toContain('aria-checked="false"');
		expect(of('Shell and files')).toContain('aria-checked="true"');
		expect(of('Shell and files')).toContain('disabled');
		expect(html).toContain('>Required<');
		expect(of('GitHub')).toContain('data-action="setToolApp"');
		expect(of('Pets')).toContain('aria-checked="false"');
	});

	it('closes each row\'s tool names behind an arrow', () => {
		const html = renderAgentHostPanels({ panels: [codex] });
		expect(html).toContain('<button class="tool-expand" data-action="toggleToolNames" data-key="codex:group:shell" aria-expanded="false" aria-label="Show the tools of Shell and files">');
		expect(html).not.toContain('exec_command');
		expect(html).not.toContain('mono ids');
	});

	it('lists an open row\'s tool names under it, escaped', () => {
		const panel = { ...codex, groups: [{ ...codex.groups[0], names: ['<b>x</b>', 'apply_patch'] }] };
		const html = renderAgentHostPanels({ panels: [panel] }, new Set(['codex:group:shell']));
		expect(html).toContain('data-key="codex:group:shell" aria-expanded="true" aria-label="Hide the tools of Shell and files"');
		expect(html).toContain('<div class="tool-names"><code>&lt;b&gt;x&lt;/b&gt;</code><code>apply_patch</code></div>');
	});

	it('opens an app and a hub group to their tools; an app with no names has no arrow', () => {
		const hub: ToolPanelView['hubGroups'] = [{ id: 'sessions', label: 'Sessions', names: ['create_session'], state: 'switchable', on: true }];
		const html = renderAgentHostPanels({ panels: [{ ...codex, hubGroups: hub }] }, new Set(['codex:app:github', 'codex:hub:sessions']));
		expect(html).toContain('<code>github.open_pr</code><code>github.comment</code>');
		expect(html).toContain('<code>create_session</code>');
		expect(html).not.toContain('data-key="codex:app:pets"');
	});

	it('says when the agent last listed its tools', () => {
		const listed = new Date(2026, 11, 4, 9, 40).getTime();
		expect(renderAgentHostPanels({ panels: [{ ...codex, foundAt: undefined, toolsFoundAt: listed }] })).toContain('found 09:40');
		expect(renderAgentHostPanels({ panels: [{ ...codex, toolsFoundAt: listed }] })).toContain('found 09:40');
	});

	it('names the app group, the time found and the off count', () => {
		const html = renderAgentHostPanels({ panels: [codex] });
		expect(html).toContain('Apps from your ChatGPT account');
		expect(html).toContain('found 17:58');
		expect(html).toContain('>New<');
		expect(html).toContain('data-action="rescanApps"');
		expect(html).toContain('12 tools off.');
		expect(html).toContain('Tools your client sends are chosen in the client.');
	});

	it('draws an ACP Hub section with required tags and a sessions switch', () => {
		const hub: ToolPanelView['hubGroups'] = [
			{ id: 'autopilot', label: 'Autopilot', names: ['task_complete'], state: 'required', on: true },
			{ id: 'sessions', label: 'Sessions', names: ['create_session'], state: 'switchable', on: true },
		];
		const html = renderAgentHostPanels({ panels: [{ ...codex, hubGroups: hub }] });
		expect(html).toContain('ACP Hub');
		const found = switches(html);
		const of = (label: string) => found.find(item => item.includes(`aria-label="${label}"`))!;
		expect(of('Autopilot')).toContain('disabled');
		expect(of('Autopilot')).toContain('aria-checked="true"');
		expect(of('Sessions')).toContain('data-action="setHubGroup"');
		expect(of('Sessions')).toContain('data-group="sessions"');
		expect(of('Sessions')).toContain('data-on="false"');
		expect(html).toMatch(/<span class="tag">Required<\/span>/);

		const bare = renderAgentHostPanels({ panels: [{ ...codex, groups: [], apps: undefined, hubGroups: hub }] });
		expect(bare).not.toContain('Built in');
		expect(bare).not.toContain('can’t be switched off');
		expect(bare).toContain('ACP Hub');
	});

	it('says a read-only agent cannot be switched', () => {
		const html = renderAgentHostPanels({ panels: [google] });
		expect(switches(html)).toEqual([]);
		expect(html).toContain('can’t be switched off yet');
		expect(html).not.toContain('rescanApps');
	});

	it('shows a scan error and a scan in progress in the app group', () => {
		const failed = renderAgentHostPanels({ panels: [{ ...codex, apps: undefined, scanError: 'The scan timed out.' }] });
		expect(failed).toContain('The scan timed out.');
		expect(failed).toContain('Image viewer');
		const running = renderAgentHostPanels({ panels: [{ ...codex, apps: undefined, scanning: true }] });
		expect(running).toMatch(/Looking for apps/);
		expect(running).toMatch(/data-action="rescanApps"[^>]*disabled/);
	});

	it('shows a tool listing and its error under Built in, never as an app group', () => {
		const claude: ToolPanelView = { ...google, accountId: 'claude', title: 'Claude', scans: true };
		const listing = renderAgentHostPanels({ panels: [{ ...claude, listing: true }] });
		expect(listing).toContain('Listing tools…');
		expect(listing).not.toMatch(/Apps from|Looking for apps/);
		expect(listing).toMatch(/data-action="rescanApps"[^>]*disabled/);
		const failed = renderAgentHostPanels({ panels: [{ ...claude, toolsError: 'The tool scan timed out.' }] });
		expect(failed).toMatch(/Built in[\s\S]*The tool scan timed out\./);
		expect(failed).not.toContain('Apps from');
	});

	it('shows no app group for an account with no apps and no error', () => {
		expect(renderAgentHostPanels({ panels: [{ ...codex, apps: undefined }] })).not.toContain('Apps from your ChatGPT account');
	});

	it('names no client product in its copy', () => {
		const html = renderAgentHostPanels({ panels: [codex, google] }) + renderNav('settings', { models: true, usage: true, server: true, agentHost: true });
		expect(html).not.toMatch(/VS Code|Copilot|editor/i);
	});
});

describe('the new-apps attention line', () => {
	const view: AgentHostToolsView = {
		panels: [{ accountId: 'codex', title: 'Codex', scans: true, scanning: false, groups: [], hubGroups: [], offCount: 0,
			apps: { label: 'Apps', items: [{ id: 'm', name: 'Metricool', tools: 3, names: [], on: true, isNew: true }, { id: 'g', name: 'GitHub', tools: 9, names: [], on: true, isNew: false }] } }],
	};

	it('names the app and offers Review in the signal style', () => {
		const html = renderAttention(attentionOf([card()], [], view));
		expect(html).toContain('Metricool');
		expect(html).toMatch(/<button class="btn signal" data-action="showAgentHost">Review<\/button>/);
		expect(html).not.toContain('GitHub');
	});

	it('leaves the line unchanged when no app is new', () => {
		expect(renderAttention(attentionOf([card()], [], { panels: [] }))).toBe(renderAttention(attentionOf([card()], [])));
		expect(renderAttention(attentionOf([card()], [], undefined))).toContain('All agents ready');
	});

	it('lets a sign-in come first', () => {
		expect(attentionOf([card({ signedIn: 'no' })], [], view)?.kind).toBe('signIn');
	});
});

describe('the Agent host page', () => {
	it('opens the view, marks the apps seen, and sends a switch', () => {
		const sent: ControlAction[] = [];
		let deliver: (state: ControlState) => void = () => undefined;
		const transport = {
			send: (action: ControlAction) => { sent.push(action); },
			onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; },
		} as ControlTransport;
		const listeners = new Map<string, (event: unknown) => void>();
		const root = { innerHTML: '', addEventListener: (name: string, fn: (event: unknown) => void) => { listeners.set(name, fn); } };
		mountPage(transport, root as unknown as HTMLElement);
		deliver({ agents: [card()], agentHost: { panels: [{ accountId: 'codex', title: 'Codex', scans: true, scanning: false, offCount: 0, hubGroups: [],
			groups: [{ id: 'sleep', label: 'Sleep', names: ['sleep'], state: 'switchable', on: true }] }] } });
		const click = (dataset: Record<string, string>) => listeners.get('click')?.({ target: { closest: () => ({ disabled: false, dataset }) } });
		expect(root.innerHTML).toContain('data-action="showSettings"');
		sent.length = 0;
		click({ action: 'showSettingsAt', position: 'agentHost' });
		expect(sent).toEqual([{ type: 'showAgentHost' }]);
		expect(root.innerHTML).toContain('data-position="agentHost" aria-pressed="true"');
		click({ action: 'setToolGroup', account: 'codex', group: 'sleep', on: 'false' });
		click({ action: 'rescanApps', account: 'codex' });
		expect(sent.slice(1)).toEqual([
			{ type: 'setToolGroup', accountId: 'codex', groupId: 'sleep', on: false },
			{ type: 'rescanApps', accountId: 'codex' },
		]);
	});

	it('opens a row\'s tool names, keeps it open across a new state, and closes it', () => {
		let deliver: (state: ControlState) => void = () => undefined;
		const transport = { send: () => undefined, onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; } } as unknown as ControlTransport;
		const listeners = new Map<string, (event: unknown) => void>();
		const root = { innerHTML: '', addEventListener: (name: string, fn: (event: unknown) => void) => { listeners.set(name, fn); } };
		mountPage(transport, root as unknown as HTMLElement);
		const state = (names: string[]): ControlState => ({ agents: [card()], agentHost: { panels: [{ accountId: 'codex', title: 'Codex', scans: true, scanning: false, offCount: 0, hubGroups: [],
			groups: [{ id: 'sleep', label: 'Sleep', names, state: 'switchable', on: true }] }] } });
		deliver(state(['clock.sleep']));
		const click = (dataset: Record<string, string>) => listeners.get('click')?.({ target: { closest: () => ({ disabled: false, dataset }) } });
		click({ action: 'showSettingsAt', position: 'agentHost' });
		expect(root.innerHTML).not.toContain('<code>clock.sleep</code>');

		click({ action: 'toggleToolNames', key: 'codex:group:sleep' });
		expect(root.innerHTML).toContain('<code>clock.sleep</code>');
		deliver(state(['clock.sleep', 'clock.wake']));
		expect(root.innerHTML).toContain('<code>clock.wake</code>');

		click({ action: 'toggleToolNames', key: 'codex:group:sleep' });
		expect(root.innerHTML).not.toContain('<code>clock.sleep</code>');
	});
});

describe('the docs view', () => {
	const html = renderDocsView();
	const summaries = [...html.matchAll(/<summary>([^<]+)<svg/g)].map(match => match[1]);

	it('has four collapsible sections, all closed to begin with', () => {
		expect(html.match(/<details/g)).toHaveLength(4);
		expect(html).not.toMatch(/<details[^>]*\bopen\b/);
		expect(summaries).toEqual(['Server', 'Agent host', 'VS Code Copilot client', 'Copilot CLI']);
	});

	it('explains the server and every server-level setting', () => {
		expect(html).toContain('127.0.0.1');
		expect(html).toContain('server.token');
		expect(html).toContain('acpHub.server.idleTimeoutMinutes');
		expect(html).toContain('acpHub.server.detached');
		expect(html).toContain('ACP_HUB_PORT');
		expect(html).toContain('<strong>Port</strong> (Settings → Server)');
		expect(html).toContain('<strong>Restored chats</strong> (Settings → Server)');
		expect(html).not.toContain('Settings for all ACP agents');
		expect(html).not.toContain('Server settings');
	});

	it('says which settings each path reads', () => {
		expect(html).toContain('Settings → Chat completions');
		expect(html).toContain('Settings → Agent host');
	});

	it('names the command that syncs the models into Copilot', () => {
		expect(html).toContain('ACP Hub: Sync Models');
	});

	it('names the command that runs the server outside VS Code', () => {
		expect(html).toContain('<pre><code>node "$env:USERPROFILE\\.vscode\\extensions\\neometric.acp-hub-for-copilot-');
		expect(html).toContain('\\dist\\server.js"</code></pre>');
		expect(html).toContain('~/.vscode/extensions/neometric.acp-hub-for-copilot-');
	});

	it('says how to make the Copilot CLI work', () => {
		expect(html).toContain('providers.json');
		expect(html).toContain('COPILOT_PROVIDERS_CONFIG');
		expect(html).toContain('restart the CLI');
	});
});

describe('the server header', () => {
	it('links the address with the token and shows a green dot while the server is alive', () => {
		const html = renderServerHeader(SERVER);
		expect(html).toContain('dot ok');
		expect(html).toContain('href="http://127.0.0.1:8791/?token=abc"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('>127.0.0.1:8791<');
	});

	it('shows a red dot and no link when the server does not answer', () => {
		const html = renderServerHeader({ ...SERVER, alive: false });
		expect(html).toContain('dot signal');
		expect(html).not.toContain('href=');
		expect(html).toContain('Server not reachable');
		expect(html).toContain('127.0.0.1:8791');
	});

	it('escapes what the server sends', () => {
		const html = renderServerHeader({ ...SERVER, url: 'http://127.0.0.1:8791/?token="><script>x</script>' });
		expect(html).not.toContain('<script>');
	});
});

describe('the server-down panel', () => {
	it('says the server is not running, with the reason and a button to start one', () => {
		const html = renderServerDown('The server on port 8791 is not running.');
		expect(html).toContain('dot signal');
		expect(html).toContain('Server not running');
		expect(html).toContain('data-action="startServer"');
		expect(html).toContain('The server on port 8791 is not running.');
	});

	it('disables the button and says it is starting while it is', () => {
		const html = renderServerDown('The server is not running.', true);
		expect(html).toMatch(/data-action="startServer" disabled/);
		expect(html).toContain('Starting…');
	});

	it('names the terminal command and the autoStart setting, for a user who would rather not use the button', () => {
		const html = renderServerDown('The server is not running.');
		expect(html).toContain('paste this in a terminal');
		expect(html).toContain('<pre><code>node &quot;$env:USERPROFILE\\.vscode\\extensions\\neometric.acp-hub-for-copilot-');
		expect(html).toContain('\\dist\\server.js&quot;</code></pre>');
		expect(html).toContain('<code>acpHub.server.autoStart</code>');
	});

	it('escapes the reason', () => {
		expect(renderServerDown('<img onerror="x">')).not.toContain('<img');
	});
});

describe('the server settings view', () => {
	it('offers the saved port, a Save button, and a Restart button that says it ends the sessions', () => {
		const html = renderServerPanels(SERVER, undefined);
		expect(html).toMatch(/<input[^>]*data-server-port[^>]*value="8791"/);
		expect(html).toContain('data-action="saveServerPort"');
		expect(html).toContain('data-action="restartServer"');
		expect(html).toContain('ends any existing sessions');
	});

	it('shows a half-typed port instead of the saved one', () => {
		expect(renderServerPanels(SERVER, '90')).toMatch(/data-server-port[^>]*value="90"/);
	});

	it('says the running and the saved port differ until a restart', () => {
		const html = renderServerPanels({ ...SERVER, savedPort: 9100 }, undefined);
		expect(html).toContain('Running on 8791; 9100 is used after a restart.');
	});

	it('names no difference when the ports agree', () => {
		expect(renderServerPanels(SERVER, undefined)).not.toContain('is used after a restart');
	});

	it('disables the port when ACP_HUB_PORT names it', () => {
		const html = renderServerPanels({ ...SERVER, portFromEnv: true }, undefined);
		expect(html).toContain('ACP_HUB_PORT');
		expect(html).toMatch(/data-server-port[^>]*disabled/);
		expect(html).toMatch(/data-action="saveServerPort"[^>]*disabled/);
	});

	it('tells the user to sync the models again after a port change', () => {
		const html = renderServerPanels(SERVER, undefined);
		expect(html).toContain('ACP Hub: Sync Models');
		expect(html).toContain('providers.json');
	});
});

describe('renderCards', () => {

	it('shows an install button for a not-installed agent', () => {
		const html = renderCards([card({ install: 'not-installed', installAction: { kind: 'install', version: '1' } })]);
		expect(html).toContain('data-action="install"');
		expect(html).toContain('Agent One');
	});

	it('shows an indeterminate progress bar during installation', () => {
		const html = renderCards([card({ install: 'installing' })]);
		expect(html).toContain('<progress aria-label="Installing agent">');
	});

	it('shows a signed-in account with Sign in again only in its menu', () => {
		const html = renderCards([card({ signedIn: 'yes' })]);
		expect(html).toContain('Signed in');
		expect(html).not.toContain('>Sign in</button>');
		expect(html).toMatch(/role="menuitem" data-action="signIn" data-agent="one"[^>]*>Sign in again</);
	});

	it('shows an unknown account status without assuming the agent is signed out', () => {
		const html = renderCards([card({ signedIn: 'unknown' })]);
		expect(html).toContain('Account status unknown');
		expect(html).not.toContain('>Sign in</button>');
	});

	it('offers sign-in when the agent reports it is signed out', () => {
		const html = renderCards([card({ signedIn: 'no' })]);
		expect(html).toContain('>Sign in</button>');
	});

	it('explains when usage is unsupported', () => {
		expect(renderCards([card()])).toContain('Usage is not supported');
	});

	it('draws a usage bar as wide as the used percent', () => {
		const html = renderCards([card({
			usage: { status: 'ok', windows: [{ label: '5h', usedPercent: 40, resets: 'in 2h' }] },
		})]);
		expect(html).toContain('width:40%');
		expect(html).toContain('resets in 2h');
		expect(html).not.toContain('Plan:');
	});

	it('escapes text from the agent', () => {
		const html = renderCards([card({ error: '<script>alert(1)</script>' })]);
		expect(html).not.toContain('<script>');
		expect(html).toContain('&lt;script&gt;');
	});

	it('renders inputs for each setting type', () => {
		const html = ([
			{ key: 'flag', label: 'Flag', description: '', type: 'boolean', value: true },
			{ key: 'mode', label: 'Mode', description: '', type: 'enum', value: 'b', options: ['a', 'b'] },
			{ key: 'list', label: 'List', description: '', type: 'string-list', value: ['x', 'y'] },
		] as AgentCardState['settings']).map(setting => renderSetting('one', setting)).join('');
		expect(html).toContain('type="checkbox" data-agent="one" data-key="flag"');
		expect(html).toContain('<option value="b" selected>');
		expect(html).toContain('value="x, y"');
	});

	it('places boolean settings inline and provides timeout explanations', () => {
		const html = ([
			{ key: 'dumpRequests', label: 'Dump requests', description: 'Debug', type: 'boolean', value: false },
			{ key: 'idleTimeoutSeconds', label: 'Idle session timeout', description: 'Session lifetime', type: 'number', value: 120 },
		] as AgentCardState['settings']).map(setting => renderSetting('one', setting)).join('');
		expect(html).toMatch(/<div class="inline"><span class="lbl">Dump requests[^]*<input class="switch" type="checkbox"/);
		expect(html).toContain('aria-label="About Dump requests"');
		expect(html).toContain('aria-label="About Idle session timeout"');
		expect(html).toContain('Session lifetime');
	});

	it('explains enum options', () => {
		const html = renderSetting('one', { key: 'toolSearch', label: 'Tool search', description: 'Load tools on demand.', type: 'enum', value: 'on', options: ['on'], optionDescriptions: ['Load tools on demand.'] });
		expect(html).toContain('aria-label="About Tool search"');
		expect(html).toContain('on: Load tools on demand.');
	});

	it('explains cache metrics', () => {
		const html = renderCards([card({ usage: { status: 'ok', windows: [{ label: 'Cumulative cache hit rate', usedPercent: 50 }] } })]);
		expect(html).toContain('aria-label="About Cumulative cache hit rate"');
		expect(html).toContain('token-weighted cache hit rate');
	});


	it('offers hidden supported agents for adding', () => {
		const html = renderCards([card({ visible: false })]);
		expect(html).toContain('Add ACP agent</summary>');
		expect(html).toContain('data-action="addAgent"');
		expect(html).not.toContain('class="panel"');
	});
});

describe('the Usage view', () => {
	const view: UsageHistoryView = {
		retentionDays: 30,
		agents: [{ id: 'claude', name: 'Claude Agent' }, { id: 'codex', name: 'Codex Agent' }],
		workspaces: [{ id: '/repo/app', name: 'app' }, { id: '/repo/<b>&', name: '<b>&' }],
		days: [
			{ d: '2026-11-09', w: 0, a: 0, v: [10, 100, 0, 20] },
			{ d: '2026-11-09', w: 1, a: 1, v: [5, 0, 0, 5] },
			{ d: '2026-11-10', w: 0, a: 0, v: [1, 40, 0, 9] },
		],
		weeks: [{ d: '2026-11-09', w: 0, a: 0, v: [11, 140, 0, 29] }],
		today: [{ d: '09', w: 0, a: 0, v: [1, 40, 0, 9] }],
		empty: false,
	};

	const totalShown = (html: string): string => /class="legend-total">Total <strong class="num">([^<]+)<\/strong>/.exec(html)?.[1] ?? '';

	it('draws the Usage tab beside Agents and Models', () => {
		expect(renderNav('usage', { models: true, usage: true })).toContain('data-action="showUsage"');
	});

	it('hides a tab the host cannot fill', () => {
		const nav = renderNav('agents', { models: false, usage: false });
		expect(nav).not.toContain('data-action="showUsage"');
		expect(nav).not.toContain('data-action="showModels"');
	});

	it('shows the retention field, the filters and the chart', () => {
		const html = renderUsageView(view, { range: '7', agents: new Set(), workspaces: new Set() });
		expect(html).toContain('data-action="setRetentionDays"');
		expect(html).toContain('data-agent-filter="claude"');
		expect(html).toContain('data-workspace-filter="/repo/app"');
		expect(html).toContain('<svg');
	});

	it('says that only Claude reports cache writes', () => {
		const html = renderUsageView(view, { range: '7', agents: new Set(), workspaces: new Set() });
		expect(html).toContain('Codex and Google never report it');
	});

	it('sums only the selected agent and workspace into the chart', () => {
		expect(totalShown(renderUsageView(view, { range: '7', agents: new Set(), workspaces: new Set() }))).toBe('190');
		expect(totalShown(renderUsageView(view, { range: '7', agents: new Set(['claude']), workspaces: new Set() }))).toBe('180');
		expect(totalShown(renderUsageView(view, { range: '7', agents: new Set(['codex']), workspaces: new Set() }))).toBe('10');
	});

	it('escapes a workspace path that carries markup', () => {
		const html = renderUsageView(view, { range: '7', agents: new Set(), workspaces: new Set() });
		expect(html).not.toContain('<b>');
		expect(html).toContain('&lt;b&gt;&amp;');
	});

	it('explains an empty history once', () => {
		const empty = { ...view, days: [], weeks: [], today: [], empty: true };
		expect(renderUsageView(empty, { range: '30', agents: new Set(), workspaces: new Set() }))
			.toContain('Recording starts now; usage before this update was never stored.');
	});
});

describe('the Usage view ranges', () => {
	/** Ten days, two workspaces, one agent: twenty points, three tokens a day. */
	const many: UsageHistoryView = {
		retentionDays: 30,
		agents: [{ id: 'claude', name: 'Claude Agent' }],
		workspaces: [{ id: '/a', name: 'a' }, { id: '/b', name: 'b' }],
		days: Array.from({ length: 10 }, (_, index) => {
			const day = `2026-11-${String(index + 1).padStart(2, '0')}`;
			return [{ d: day, w: 0, a: 0, v: [1, 0, 0, 0] as [number, number, number, number] }, { d: day, w: 1, a: 0, v: [2, 0, 0, 0] as [number, number, number, number] }];
		}).flat(),
		weeks: [],
		today: [],
		empty: false,
	};

	const totalShown = (html: string): string => /class="legend-total">Total <strong class="num">([^<]+)<\/strong>/.exec(html)?.[1] ?? '';

	it('keeps the days of the range, not the last rows of it', () => {
		expect(totalShown(renderUsageView(many, { range: '30', agents: new Set(), workspaces: new Set() }))).toBe('30');
		expect(totalShown(renderUsageView(many, { range: '7', agents: new Set(), workspaces: new Set() }))).toBe('21');
	});

	it('leaves out a selected workspace the snapshot no longer has, instead of emptying the chart', () => {
		expect(totalShown(renderUsageView(many, { range: '30', agents: new Set(), workspaces: new Set(['/gone']) }))).toBe('30');
	});

	it('still honours a selection the snapshot does have', () => {
		expect(totalShown(renderUsageView(many, { range: '30', agents: new Set(), workspaces: new Set(['/b']) }))).toBe('20');
	});
});

describe('account cards', () => {
	const perAccount = [{ key: 'enabled', label: 'Enabled', description: '', type: 'boolean' as const, value: true, perAccount: true }];
	const shared = { key: 'idleTimeoutSeconds', label: 'Idle session timeout', description: '', type: 'number' as const, value: 120 };
	const base = (): AgentCardState => card({ id: 'base', displayName: 'Base', accountName: '', prefix: 'base', aliases: [], accountsEnabled: true, settings: [shared, ...perAccount] });
	const work = (): AgentCardState => card({ id: 'base-work', displayName: 'Base', accountOf: 'base', accountName: 'Work', prefix: 'base-work', aliases: [], removable: false, settings: perAccount });

	it('draws accounts as rows inside their type card', () => {
		const html = renderCards([base(), work()]);
		expect(html.match(/<section class="panel"/g)).toHaveLength(1);
		expect(html).toContain('<section class="panel" data-agent="base" tabindex="-1">');
		expect(html).toMatch(/data-action="setAccountsEnabled" data-agent="base"/);
		expect(html).toMatch(/data-account="base"[^]*data-action="setEnabled" data-agent="base"[^]*Default/);
		expect(html).toMatch(/data-account="base-work"[^]*data-action="setEnabled" data-agent="base-work"[^]*Work/);
		expect(html.indexOf('data-account="base"')).toBeLessThan(html.indexOf('data-account="base-work"'));
	});

	it('labels the card switch Agent and lists the accounts, each with its own switch first', () => {
		const html = renderCards([base(), work()]);
		expect(html).toMatch(/<label class="scope"[^>]*>[^]*Agent<input class="switch" type="checkbox" data-action="setAccountsEnabled"/);
		expect(html).toContain('<div class="alist">');
		expect(html).toMatch(/<div class="alist-head"><span>Accounts<\/span><span class="num">2<\/span><\/div>/);
		expect(html).toMatch(/<div class="acct-line"><input class="switch sm" type="checkbox" aria-label="Use Work" data-action="setEnabled" data-agent="base-work"/);
		expect(html).not.toContain('>Enabled<');
		expect(renderCards([base()])).not.toContain('alist-head');
	});

	it('shows Off for an account that is switched off', () => {
		const html = renderCards([base(), { ...work(), enabled: false }]);
		expect(html).toMatch(/data-account="base-work"[^]*<span class="st">Off<\/span>/);
	});

	it('keeps both switches when the agent is off and has one account', () => {
		const html = renderCards([{ ...base(), accountsEnabled: false }]);
		expect(html).toContain('data-action="setAccountsEnabled" data-agent="base"');
		expect(html).toContain('data-action="setEnabled" data-agent="base"');
	});

	it('offers Add account in the footer and Remove account in each row, and no settings on the card', () => {
		const html = renderCards([base(), work()]);
		expect(html).toMatch(/<button class="btn" data-action="openAddAccount" data-agent="base"[^>]*>[^]*Add account<\/button>/);
		expect(html).not.toContain('data-action="addAccount"');
		expect(html).toMatch(/data-action="removeAccount" data-agent="base"/);
		expect(html).toMatch(/data-action="removeAccount" data-agent="base-work"/);
		expect(html).not.toContain('Idle session timeout');
		expect(html).toContain('data-action="uninstall"');
	});

	it('hides Add account where the type cannot take one more', () => {
		expect(renderCards([{ ...base(), canAddAccount: false }, work()])).not.toContain('data-action="openAddAccount"');
	});

	it('asks once more before removing an account', () => {
		const html = renderCards([base(), work()], { confirmRemove: new Set(['base-work']) });
		expect(html).toContain('data-action="confirmRemoveAccount" data-agent="base-work"');
		expect(html).toContain('Its sign-in and saved chats are deleted');
		const primary = renderCards([base(), work()], { confirmRemove: new Set(['base']) });
		expect(primary).toContain('the agent\'s own sign-in stays on this computer');
	});

	it('shows an add or remove error once, above the rows, not in the Default row', () => {
		const html = renderCards([{ ...base(), error: 'An account with this name already exists.' }, work()]);
		expect(html.match(/already exists/g)).toHaveLength(1);
		expect(html.indexOf('already exists')).toBeLessThan(html.indexOf('data-account="base"'));
		const rowError = renderCards([base(), { ...work(), error: 'Sign-in failed' }]);
		expect(rowError.indexOf('Sign-in failed')).toBeGreaterThan(rowError.indexOf('data-account="base-work"'));
	});

	it('opens the add panel with a name field and the ids its models will get', () => {
		const html = renderCards([base()], { addOpen: new Set(['base']), nameDrafts: new Map([['base', 'Wor']]) });
		expect(html).toMatch(/data-account-name[^>]*value="Wor"/);
		expect(html).toContain('base-wor/&lt;model&gt;');
		expect(html).toMatch(/data-action="addAccount" data-agent="base"[^>]*>Sign in/);
		expect(html).not.toContain('data-action="openAddAccount"');
		const first = renderCards([{ ...base(), added: false }], { addOpen: new Set(['base']) });
		expect(first).toContain('>base/&lt;model&gt;');
	});

	it('starts the add panel empty and previews the bare prefix with example models', () => {
		const html = renderCards([{ ...base(), added: false, accountName: undefined, exampleModels: ['sonnet', 'opus'] }], { addOpen: new Set(['base']) });
		expect(html).toMatch(/data-account-name[^>]*value=""/);
		expect(html).toContain('<code>base/sonnet</code>');
		expect(html).toContain('<code>base/opus</code>');
		expect(html).not.toContain('aria-invalid');
		expect(html).not.toMatch(/data-action="addAccount" data-agent="base" disabled/);
	});

	it('offers the blank name as the default only while the type has no default', () => {
		const caption = 'Leave the name blank to make this the default account.';
		expect(renderCards([{ ...base(), added: false, accountName: undefined }], { addOpen: new Set(['base']) })).toContain(caption);
		expect(renderCards([{ ...base(), accountName: 'Home' }, work()], { addOpen: new Set(['base']) })).toContain(caption);
		const taken = renderCards([base(), work()], { addOpen: new Set(['base']) });
		expect(taken).not.toContain(caption);
		expect(taken).toMatch(/data-action="addAccount" data-agent="base" disabled/);
	});

	it('labels a blank-named account Default and names a named one by its name, never twice', () => {
		const html = renderCards([base(), work()]);
		expect(html).toMatch(/data-account="base"[^]*<span class="name">Default<\/span>/);
		expect(html).toContain('<span class="name">Work</span>');
		expect(html).not.toContain('Base · Work');
		expect(html).toContain('<h2 class="name">Base</h2>');
		const named = renderCards([{ ...base(), accountName: 'Home' }, work()]);
		expect(named).toContain('<h2 class="name">Base</h2>');
		expect(named).toContain('<span class="name">Home</span>');
		expect(named).not.toContain('Home · ');
	});

	it('lists the old prefixes of an account, each with a remove button', () => {
		const html = renderCards([base(), { ...work(), aliases: ['base-personal'] }]);
		expect(html).toContain('<code>base-personal/</code>');
		expect(html).toMatch(/<button[^>]*data-action="removeAccountAlias" data-agent="base-work" data-alias="base-personal"/);
		expect(renderCards([base(), work()])).not.toContain('removeAccountAlias');
	});

	it('offers Rename in the menu of each account', () => {
		const html = renderCards([base(), work()]);
		expect(html).toMatch(/data-action="openRenameAccount" data-agent="base"/);
		expect(html).toMatch(/data-action="openRenameAccount" data-agent="base-work"/);
		expect(html).not.toContain('data-rename-name');
	});

	it('opens the rename panel with the current name, the new ids and the note that the old ones keep working', () => {
		const accounts = [{ ...base(), exampleModels: ['sonnet'] }, work()];
		const open = renderCards(accounts, { renameOpen: new Set(['base']) });
		expect(open).toMatch(/data-rename-name[^>]*data-agent="base"[^>]*value=""/);
		expect(open).not.toContain('Old ids keep working');
		const html = renderCards(accounts, { renameOpen: new Set(['base']), renameDrafts: new Map([['base', 'Work 2']]) });
		expect(html).toMatch(/data-rename-name[^>]*value="Work 2"/);
		expect(html).toContain('<code>base-work-2/sonnet</code>');
		expect(html).toContain('Old ids keep working: <span class="mono">base/</span>');
		expect(html).toMatch(/data-action="saveRenameAccount" data-agent="base"(?![^>]*disabled)/);
		expect(html).toMatch(/data-action="cancelRenameAccount" data-agent="base"/);
	});

	it('checks a rename against the other accounts and lets an account keep its own name', () => {
		const accounts = [base(), work()];
		const taken = renderCards(accounts, { renameOpen: new Set(['base-work']), renameDrafts: new Map([['base-work', 'base-work']]) });
		expect(taken).not.toContain('already used');
		const same = renderCards(accounts, { renameOpen: new Set(['base-work']), renameDrafts: new Map([['base-work', 'WORK']]) });
		expect(same).not.toContain('aria-invalid');
		expect(same).not.toContain('Old ids keep working');
		const clash = renderCards([base(), work(), { ...work(), id: 'base-home', accountName: 'Home', prefix: 'base-home' }], { renameOpen: new Set(['base-work']), renameDrafts: new Map([['base-work', 'home']]) });
		expect(clash).toContain('“Home” is already used by another Base account.');
		expect(clash).toMatch(/data-action="saveRenameAccount" data-agent="base-work" disabled/);
		const blank = renderCards(accounts, { renameOpen: new Set(['base-work']), renameDrafts: new Map([['base-work', '']]) });
		expect(blank).toMatch(/data-action="saveRenameAccount" data-agent="base-work" disabled/);
	});

	it('previews the prefixed example ids of a second account', () => {
		const html = renderCards([{ ...base(), exampleModels: ['sonnet', 'opus'] }], { addOpen: new Set(['base']), nameDrafts: new Map([['base', 'Team A']]) });
		expect(html).toContain('<code>base-team-a/sonnet</code>');
		expect(html).not.toContain('keeps the short');
	});

	it('flags a name that is already used and disables Sign in', () => {
		const html = renderCards([base(), work()], { addOpen: new Set(['base']), nameDrafts: new Map([['base', 'work']]) });
		expect(html).toMatch(/data-account-name[^>]*aria-invalid="true"/);
		expect(html).toContain('“Work” is already used by another Base account.');
		expect(html).toMatch(/data-action="addAccount" data-agent="base" disabled/);
		const bySlug = renderCards([base(), { ...work(), accountName: 'My Work' }], { addOpen: new Set(['base']), nameDrafts: new Map([['base', 'my-work']]) });
		expect(bySlug).toContain('“My Work” is already used by another Base account.');
	});

	it('refuses a name that starts or ends with a hyphen, whose id the server could not keep', () => {
		for (const name of ['work-', '-work', 'work -']) {
			const html = renderCards([base()], { addOpen: new Set(['base']), nameDrafts: new Map([['base', name]]) });
			expect(html).toContain('Do not start or end the name with a hyphen.');
			expect(html).toMatch(/data-action="addAccount" data-agent="base" disabled/);
		}
	});

	it('shows every account as Off while the agent switch is off', () => {
		const html = renderCards([{ ...base(), accountsEnabled: false }, work()]);
		expect(html).toMatch(/data-account="base"[^]*?<span class="st">Off<\/span>/);
		expect(html).toMatch(/data-account="base-work"[^]*?<span class="st">Off<\/span>/);
		expect(html).not.toContain('Signed in');
	});

	it('announces only the name error, never the example ids', () => {
		const html = renderCards([base(), work()], { addOpen: new Set(['base']), nameDrafts: new Map([['base', 'work']]) });
		expect(html).toMatch(/<div class="name-error" id="agent:base-error" data-name-error="agent:base" aria-live="polite"><p class="fld-error">/);
		expect(html).toMatch(/aria-describedby="agent:base-error"/);
		expect(html).not.toContain('role="alert"');
		expect(html).toMatch(/<div data-name-ids="agent:base"><p class="caption">Its models appear as/);
	});

	it('disables Sign in for an empty name while the type has a default, without showing an error', () => {
		const html = renderCards([base()], { addOpen: new Set(['base']) });
		expect(html).toMatch(/data-action="addAccount" data-agent="base" disabled/);
		expect(html).not.toContain('fld-error');
	});

	it('does not flag the name of a failed attempt as used', () => {
		const html = renderCards([{ ...base(), adding: { name: 'Work 2', accountId: 'base-work-2', step: 'failed', message: 'Cancelled.' } }, work()]);
		expect(html).toMatch(/data-account-name[^>]*value="Work 2"/);
		expect(html).not.toContain('aria-invalid');
	});

	it('shows the two checks while an account is being added, then why it was not', () => {
		const signingIn = renderCards([{ ...base(), adding: { name: 'Work 2', accountId: 'base-work-2', step: 'signIn', signInUrl: { url: 'https://login.test/', message: 'Sign in' } } }]);
		expect(signingIn).toContain('Adding Work 2');
		expect(signingIn).toContain('Waiting for you to sign in...');
		expect(signingIn).toContain('data-action="cancelAddAccount" data-agent="base"');
		expect(signingIn).toContain('data-action="copySignInUrl" data-agent="base-work-2"');
		expect(signingIn).not.toContain('data-account-name');

		const reading = renderCards([{ ...base(), adding: { name: 'Work 2', accountId: 'base-work-2', step: 'usage' } }]);
		expect(reading).toMatch(/class="done"[^]*Signed in[^]*Reading usage/);

		const failed = renderCards([{ ...base(), adding: { name: 'Work 2', accountId: 'base-work-2', step: 'failed', message: 'The sign-in was not finished.' } }]);
		expect(failed).toContain('The sign-in was not finished. No account was added.');
		expect(failed).toMatch(/data-account-name[^>]*value="Work 2"/);
		expect(failed).toMatch(/data-action="addAccount" data-agent="base"[^>]*>Try again/);
		expect(failed).toContain('class="checks"><li class="fail">');
	});

	it('never lists an account in Add agent', () => {
		const html = renderCards([card({ id: 'x', visible: false }), { ...work(), visible: false }]);
		expect(html).toContain('data-action="addAgent" data-agent="x"');
		expect(html).not.toContain('base-work');
	});

	it('says an installed agent has no account yet, and offers Add account as the thing that needs the user', () => {
		const html = renderCards([card({ added: false })]);
		expect(html).toContain('No account yet.');
		expect(html).toMatch(/class="btn signal" data-action="openAddAccount" data-agent="one"/);
		expect(html).not.toContain('setAccountsEnabled');
		expect(html).not.toContain('data-account="one"');
		expect(renderCards([card({ added: false, install: 'not-installed' })])).not.toContain('openAddAccount');
	});

	it('warns past ten accounts', () => {
		const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...work(), id: `base-w${i}`, accountName: `W${i}` }));
		expect(renderCards([base(), ...many(11)])).toContain('runs its own processes');
		expect(renderCards([base(), ...many(10)])).not.toContain('runs its own processes');
	});
});

describe('the account controls of the page', () => {
	const type = card({ id: 'base', accountsEnabled: true, accountName: '', prefix: 'base', aliases: [] });
	const extra = card({ id: 'base-work', accountOf: 'base', accountName: 'Work', prefix: 'base-work', aliases: [], removable: false });

	function mount() {
		const sent: ControlAction[] = [];
		let deliver: (state: ControlState) => void = () => undefined;
		const transport = {
			send: (action: ControlAction) => { sent.push(action); },
			onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; },
		} as ControlTransport;
		const listeners = new Map<string, (event: unknown) => void>();
		const root = { innerHTML: '', addEventListener: (name: string, fn: (event: unknown) => void) => { listeners.set(name, fn); } };
		mountPage(transport, root as unknown as HTMLElement);
		deliver({ agents: [type, extra] });
		sent.length = 0;
		const click = (action: string, agent: string, more: Record<string, string> = {}) => listeners.get('click')?.({ target: { closest: () => ({ disabled: false, dataset: { action, agent, ...more } }) } });
		return { root, sent, click, listeners, deliver };
	}

	it('sends removeAccount only after the confirmation', () => {
		const { root, sent, click } = mount();
		click('removeAccount', 'base-work');
		expect(sent).toEqual([]);
		expect(root.innerHTML).toContain('data-action="confirmRemoveAccount"');
		click('confirmRemoveAccount', 'base-work');
		expect(sent).toEqual([{ type: 'removeAccount', agentId: 'base-work' }]);
	});

	it('sends the typed name with addAccount', () => {
		const { sent, click, listeners } = mount();
		listeners.get('input')?.({ target: { dataset: { accountName: 'true', agent: 'base' }, value: 'Work 2' } });
		click('addAccount', 'base');
		expect(sent).toEqual([{ type: 'addAccount', agentId: 'base', name: 'Work 2' }]);
	});

	it('keeps the typed name until the account appears in the state', () => {
		const { root, click, listeners, deliver } = mount();
		click('openAddAccount', 'base');
		listeners.get('input')?.({ target: { dataset: { accountName: 'true', agent: 'base' }, value: 'Work 2' } });
		click('addAccount', 'base');
		expect(root.innerHTML).toContain('value="Work 2"');

		deliver({ agents: [{ ...type, error: 'An account with this name already exists.' }, extra] });
		expect(root.innerHTML).toContain('value="Work 2"');

		deliver({ agents: [type, extra, card({ id: 'base-work-2', accountOf: 'base', accountName: 'Work 2', removable: false })] });
		expect(root.innerHTML).not.toContain('value="Work 2"');
		expect(root.innerHTML).not.toContain('data-account-name');
	});

	it('sends a blank name for the first account of a type when none was typed', () => {
		const { sent, click, deliver } = mount();
		deliver({ agents: [{ ...type, added: false, accountName: undefined }] });
		click('openAddAccount', 'base');
		click('addAccount', 'base');
		expect(sent).toEqual([{ type: 'addAccount', agentId: 'base', name: '' }]);
	});

	it('sends no blank name while the type has a default', () => {
		const { sent, click } = mount();
		click('openAddAccount', 'base');
		click('addAccount', 'base');
		expect(sent).toEqual([]);
	});

	it('renames an account from its panel, and closes the panel once the state shows the new name', () => {
		const { root, sent, click, listeners, deliver } = mount();
		click('openRenameAccount', 'base-work');
		expect(root.innerHTML).toContain('data-rename-name="true" data-agent="base-work"');
		listeners.get('input')?.({ target: { dataset: { renameName: 'true', agent: 'base-work' }, value: 'Work 2' } });
		click('saveRenameAccount', 'base-work');
		expect(sent).toEqual([{ type: 'renameAccount', agentId: 'base-work', name: 'Work 2' }]);
		expect(root.innerHTML).toContain('data-rename-name');
		deliver({ agents: [type, { ...extra, accountName: 'Work 2' }] });
		expect(root.innerHTML).not.toContain('data-rename-name');
	});

	it('keeps the rename panel and its draft when the rename is refused', () => {
		const { root, sent, click, listeners, deliver } = mount();
		click('openRenameAccount', 'base-work');
		listeners.get('input')?.({ target: { dataset: { renameName: 'true', agent: 'base-work' }, value: 'Home' } });
		click('saveRenameAccount', 'base-work');
		deliver({ agents: [type, { ...extra, error: 'Taken.' }] });
		expect(sent).toHaveLength(1);
		expect(root.innerHTML).toContain('data-rename-name');
		expect(root.innerHTML).toMatch(/data-rename-name[^>]*value="Home"/);
		expect(root.innerHTML).toContain('Taken.');
	});

	it('sends nothing for the same name, ignoring case and spacing, and closes the panel', () => {
		const { root, sent, click, listeners } = mount();
		click('openRenameAccount', 'base-work');
		listeners.get('input')?.({ target: { dataset: { renameName: 'true', agent: 'base-work' }, value: '  WORK ' } });
		click('saveRenameAccount', 'base-work');
		expect(sent).toEqual([]);
		expect(root.innerHTML).not.toContain('data-rename-name');
	});

	it('drops a rename with Cancel', () => {
		const { root, sent, click, listeners } = mount();
		click('openRenameAccount', 'base-work');
		listeners.get('input')?.({ target: { dataset: { renameName: 'true', agent: 'base-work' }, value: 'Other' } });
		click('cancelRenameAccount', 'base-work');
		expect(sent).toEqual([]);
		expect(root.innerHTML).not.toContain('data-rename-name');
		click('openRenameAccount', 'base-work');
		expect(root.innerHTML).toMatch(/data-rename-name[^>]*value="Work"/);
	});

	it('sends removeAccountAlias with the alias of the button', () => {
		const { sent, click } = mount();
		click('removeAccountAlias', 'base-work', { alias: 'base-old' });
		expect(sent).toEqual([{ type: 'removeAccountAlias', agentId: 'base-work', alias: 'base-old' }]);
	});

	it('does not send a name that is already used', () => {
		const { sent, click, listeners } = mount();
		click('openAddAccount', 'base');
		listeners.get('input')?.({ target: { dataset: { accountName: 'true', agent: 'base' }, value: 'WORK' } });
		click('addAccount', 'base');
		expect(sent).toEqual([]);
	});

	it('checks the name and updates the example ids as it is typed, without a redraw', () => {
		const attributes = new Map<string, string>();
		let errorWrites = 0;
		let errorHtml = '';
		const error = { get innerHTML() { return errorHtml; }, set innerHTML(value: string) { errorWrites++; errorHtml = value; } };
		const ids = { innerHTML: '' };
		const button = { disabled: false };
		const found = new Map<string, unknown>([['[data-name-error="agent:base"]', error], ['[data-name-ids="agent:base"]', ids], ['[data-action="addAccount"][data-agent="base"]', button]]);
		const sent: ControlAction[] = [];
		let deliver: (state: ControlState) => void = () => undefined;
		const transport = {
			send: (action: ControlAction) => { sent.push(action); },
			onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; },
		} as ControlTransport;
		const listeners = new Map<string, (event: unknown) => void>();
		const root = { innerHTML: '', addEventListener: (name: string, fn: (event: unknown) => void) => { listeners.set(name, fn); }, querySelector: (selector: string) => found.get(selector) ?? null };
		mountPage(transport, root as unknown as HTMLElement);
		deliver({ agents: [{ ...type, exampleModels: ['sonnet'] }, extra] });
		const input = { dataset: { accountName: 'true', agent: 'base' }, value: '', setAttribute: (name: string, value: string) => attributes.set(name, value), removeAttribute: (name: string) => attributes.delete(name) };

		listeners.get('input')?.({ target: { ...input, value: 'work' } });
		expect(attributes.get('aria-invalid')).toBe('true');
		expect(errorHtml).toContain('“Work” is already used by another Agent One account.');
		expect(button.disabled).toBe(true);

		// The same message is not written again, so a screen reader does not repeat it.
		listeners.get('input')?.({ target: { ...input, value: 'WORK' } });
		expect(errorWrites).toBe(1);

		listeners.get('input')?.({ target: { ...input, value: 'Team A' } });
		expect(attributes.has('aria-invalid')).toBe(false);
		expect(errorHtml).toBe('');
		expect(ids.innerHTML).toContain('<code>base-team-a/sonnet</code>');
		expect(button.disabled).toBe(false);
	});

	it('cancels an add that runs, and only closes one that has not started', () => {
		const { sent, click, deliver } = mount();
		click('openAddAccount', 'base');
		click('closeAddAccount', 'base');
		expect(sent).toEqual([]);
		deliver({ agents: [{ ...type, adding: { name: 'Work 2', accountId: 'base-work-2', step: 'signIn' } }, extra] });
		click('cancelAddAccount', 'base');
		expect(sent).toEqual([{ type: 'cancelAddAccount', agentId: 'base' }]);
	});

});
