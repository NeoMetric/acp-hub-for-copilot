/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { AgentCardState, AgentHostToolsView, SettingView } from '../../src/ui/messages';
import { renderSettingsPage, settingsPositionsOf, type SettingsPageInput } from '../../src/ui/settingsView';

function card(overrides: Partial<AgentCardState> = {}): AgentCardState {
	return {
		id: 'claude',
		displayName: 'Claude Agent',
		vendor: 'claude',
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

const CLAUDE_SETTINGS: SettingView[] = [
	{ key: 'toolSearch', label: 'Tool search', description: '', type: 'enum', value: 'on', options: ['on', 'off'] },
	{ key: 'showThinking', label: 'Show thinking text', description: '', type: 'boolean', value: true },
	{ key: 'enabled', label: 'Enabled', description: '', type: 'boolean', value: true, perAccount: true },
];

const RESTORED = (detail: string): SettingView[] => [
	{ key: 'resume.transcriptDetail', label: 'Restored chat detail', description: '', type: 'enum', value: detail, options: ['compact', 'full'] },
	{ key: 'resume.transcriptMaxCharacters', label: 'Restored chat size limit', description: '', type: 'number', value: 40000 },
	{ key: 'resume.transcriptMaxToolResultCharacters', label: 'Restored tool result limit', description: '', type: 'number', value: 4000 },
];

const AGENT_HOST: AgentHostToolsView = {
	panels: [{ accountId: 'codex', title: 'Codex', scans: false, scanning: false, offCount: 0, hubGroups: [],
		groups: [{ id: 'sleep', label: 'Sleep', names: ['sleep'], state: 'switchable', on: true }] }],
};

const CHAT_LINE = 'These apply to requests on <code>/v1/chat/completions</code>. Chats that run through the agent host are not affected.';
const AGENT_HOST_LINE = 'These apply to chats that run through the agent host. Each agent runs on its CLI\'s defaults; chat completions is not affected.';
const SERVER_LINE = 'These apply to the server and to both paths.';
const RESTORED_CAPTION = 'How much of an earlier conversation is carried forward: on chat completions, when a saved chat restarts its session; on the agent host, when a chat switches to another agent.';

const page = (overrides: Partial<SettingsPageInput> = {}): string => renderSettingsPage({
	position: 'chat',
	agents: [card({ settings: CLAUDE_SETTINGS })],
	restored: RESTORED('compact'),
	agentHost: AGENT_HOST,
	...overrides,
});

const switchLabels = (html: string): string[] => [...html.matchAll(/<button data-action="showSettingsAt" data-position="[^"]+" aria-pressed="(?:true|false)">([^<]+)<\/button>/g)].map(match => match[1]);

describe('the Settings view', () => {
	it('heads the page Settings with the switch, and the chat position names its path', () => {
		const html = page();
		expect(html.match(/<h1>/g)).toHaveLength(1);
		expect(html).toContain('<h1>Settings</h1>');
		expect(switchLabels(html)).toEqual(['Chat completions', 'Agent host', 'Server']);
		expect(html).toContain('data-position="chat" aria-pressed="true"');
		expect(html).toContain('data-position="server" aria-pressed="false"');
		expect(html).toContain(CHAT_LINE);
	});

	it('leaves Agent host out of the switch without an agent host', () => {
		expect(switchLabels(page({ agentHost: undefined }))).toEqual(['Chat completions', 'Server']);
		expect(settingsPositionsOf(false)).toEqual(['chat', 'server']);
		expect(settingsPositionsOf(true)).toEqual(['chat', 'agentHost', 'server']);
	});

	it('shows a panel per agent type with today\'s fields and none for an agent with no settings', () => {
		const html = page({ agents: [card({ settings: CLAUDE_SETTINGS }), card({ id: 'codex', displayName: 'Codex Agent', settings: [CLAUDE_SETTINGS[2]] })] });
		expect(html).toContain('<section class="panel" data-settings-agent="claude"><div class="panel-head"><h2>Claude Agent</h2></div>');
		expect(html).toContain('data-agent="claude" data-key="toolSearch"');
		expect(html).toContain('data-agent="claude" data-key="showThinking"');
		expect(html).not.toContain('data-key="enabled"');
		expect(html).not.toContain('data-settings-agent="codex"');
	});

	it('puts the models below the agent panels when the host has them', () => {
		const html = page({ models: '<div id="models-marker"></div>' });
		expect(html.indexOf('id="models-marker"')).toBeGreaterThan(html.indexOf('data-settings-agent="claude"'));
		expect(page()).not.toContain('models-marker');
	});

	it('shows the tool panels and the agent-host path line at the agent-host position', () => {
		const html = page({ position: 'agentHost' });
		expect(html).toContain(AGENT_HOST_LINE);
		expect(html.match(/class="panel tools-panel"/g)).toHaveLength(1);
		expect(html).not.toContain('<h1>Agent host</h1>');
		expect(html).not.toContain('data-settings-agent');
	});

	it('shows the server panels and the restored chats at the server position', () => {
		const html = page({ position: 'server', server: '<div id="server-marker"></div>', restored: RESTORED('full') });
		expect(html).toContain(SERVER_LINE);
		expect(html).toContain('id="server-marker"');
		expect(html).toContain('<h2>Restored chats</h2>');
		expect(html).toContain(RESTORED_CAPTION);
		expect(html).toContain('data-global="true" data-key="resume.transcriptDetail"');
		expect(html.match(/<input[^>]*data-key="resume\.transcriptMax[^"]*"[^>]* disabled[^>]*>/g)).toHaveLength(2);
	});

	it('shows the restored chats at the server position even without a server', () => {
		const html = page({ position: 'server', server: undefined });
		expect(html).toContain('<h2>Restored chats</h2>');
		expect(html).not.toMatch(/<input[^>]*data-key="resume\.transcriptMax[^"]*"[^>]* disabled/);
	});
});
