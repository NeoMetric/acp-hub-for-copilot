/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { escapeHtml } from './html';
import type { AgentCardState, AgentHostToolsView, SettingView } from './messages';
import { renderAgentHostPanels, renderRestoredChatFields, renderSetting } from './render';

/** Where the Settings view stands: the settings of one path, or those of the server, which both paths share. */
export type SettingsPosition = 'chat' | 'agentHost' | 'server';

export interface SettingsPageInput {
	readonly position: SettingsPosition;
	/** The agent type entries the Agents page shows. */
	readonly agents: readonly AgentCardState[];
	/** The restored-chat settings (`resume.*`), which both paths read. */
	readonly restored: readonly SettingView[];
	/** The models and their names, when the host has them. */
	readonly models?: string;
	readonly agentHost?: AgentHostToolsView;
	/** The Agent host rows whose tool names are open. */
	readonly openTools?: ReadonlySet<string>;
	/** The server's own panels, when the host has a server. */
	readonly server?: string;
}

const POSITION_LABELS: Record<SettingsPosition, string> = { chat: 'Chat completions', agentHost: 'Agent host', server: 'Server' };

const PATH_LINES: Record<SettingsPosition, string> = {
	chat: 'These apply to requests on <code>/v1/chat/completions</code>. Chats that run through the agent host are not affected.',
	agentHost: 'These apply to chats that run through the agent host. Each agent runs on its CLI\'s defaults; chat completions is not affected. A change applies from each chat\'s next message: the agent restarts once no turn is running, and an open chat reloads its session once, which starts its cache over.',
	server: 'These apply to the server and to both paths.',
};

const RESTORED_CAPTION = 'How much of an earlier conversation is carried forward: on chat completions, when a saved chat restarts its session; on the agent host, when a chat switches to another agent.';

/** The positions this host can fill; Agent host needs one, the others are always there. */
export function settingsPositionsOf(hasAgentHost: boolean): SettingsPosition[] {
	return hasAgentHost ? ['chat', 'agentHost', 'server'] : ['chat', 'server'];
}

function renderSwitch(positions: readonly SettingsPosition[], current: SettingsPosition): string {
	const buttons = positions.map(position =>
		`<button data-action="showSettingsAt" data-position="${position}" aria-pressed="${position === current}">${POSITION_LABELS[position]}</button>`).join('');
	return `<div class="seg" role="group" aria-label="Settings for">${buttons}</div>`;
}

function renderAgentPanel(agent: AgentCardState): string {
	const fields = agent.settings.filter(setting => !setting.perAccount).map(setting => renderSetting(agent.id, setting)).join('');
	if (!fields) {
		return '';
	}
	return `<section class="panel" data-settings-agent="${escapeHtml(agent.id)}"><div class="panel-head"><h2>${escapeHtml(agent.displayName)}</h2></div>${fields}</section>`;
}

function renderChat(input: SettingsPageInput): string {
	const panels = input.agents.map(renderAgentPanel).join('');
	return (panels ? `<div class="grid-2">${panels}</div>` : '')
		+ (input.models ? `<div class="settings-models">${input.models}</div>` : '');
}

function renderServer(input: SettingsPageInput): string {
	const restored = `<section class="panel settings-restored"><div class="panel-head"><h2>Restored chats</h2></div>`
		+ `<p class="caption">${RESTORED_CAPTION}</p>${renderRestoredChatFields(input.restored)}</section>`;
	return (input.server ?? '') + restored;
}

/** The Settings view: a switch between the two paths and the server, and the settings of the one chosen. */
export function renderSettingsPage(input: SettingsPageInput): string {
	const positions = settingsPositionsOf(input.agentHost !== undefined);
	const position = positions.includes(input.position) ? input.position : 'chat';
	const body = position === 'agentHost' && input.agentHost ? renderAgentHostPanels(input.agentHost, input.openTools)
		: position === 'server' ? renderServer(input)
			: renderChat(input);
	return `<div class="page-head settings-head"><div><h1>Settings</h1></div>${renderSwitch(positions, position)}</div>`
		+ `<p class="caption settings-path">${PATH_LINES[position]}</p>`
		+ body;
}
