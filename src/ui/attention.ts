/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentCardState, AgentHostToolsView, ProviderCardState } from './messages';

export interface AttentionItem {
	kind: 'signIn' | 'addAccount' | 'keyRejected' | 'error' | 'newApps' | 'install' | 'update';
	targetId: string;
	name: string;
	text: string;
}

export interface ReadyCount {
	ready: number;
	total: number;
	needsSignIn: number;
	/** Installed agents on the page with no account added yet. */
	needsAccount: number;
}

function agentName(agent: AgentCardState): string {
	return agent.accountName ? `${agent.displayName} · ${agent.accountName}` : agent.displayName;
}

function isActive(agent: AgentCardState): boolean {
	return agent.added && agent.install === 'installed' && agent.enabled && agent.visible;
}

/** An installed agent on the page that has no account yet and is not adding one. */
function needsAccount(agent: AgentCardState, agents: readonly AgentCardState[]): boolean {
	return agent.accountOf === undefined && agent.install === 'installed' && agent.visible && !agent.adding
		&& !agent.added && !agents.some(other => other.accountOf === agent.id && other.added);
}

const MAX_NAMED_APPS = 3;

/** The apps no one has looked at yet, named with the account that found them. */
function newAppsItem(agentHost: AgentHostToolsView): AttentionItem | undefined {
	const found = agentHost.panels.flatMap(panel => (panel.apps?.items ?? []).filter(app => app.isNew).map(app => ({ name: app.name, title: panel.title })));
	if (found.length === 0) {
		return undefined;
	}
	const shown = found.slice(0, MAX_NAMED_APPS).map(app => app.name).join(', ');
	const more = found.length > MAX_NAMED_APPS ? ` and ${found.length - MAX_NAMED_APPS} more` : '';
	const title = new Set(found.map(app => app.title)).size === 1 ? found[0].title : 'your agents';
	const text = found.length === 1
		? `${title} has a new app: ${shown}. It starts on.`
		: `${title} has ${found.length} new apps: ${shown}${more}. They start on.`;
	return { kind: 'newApps', targetId: '', name: shown, text };
}

/** One shared notice stream: authentication, errors, runtime updates/installations, then new apps. */
export function attentionOf(
	agents: readonly AgentCardState[],
	providers: readonly ProviderCardState[] = [],
	agentHost?: AgentHostToolsView,
): AttentionItem | undefined {
	const signedOut = agents.find((a) => isActive(a) && a.signedIn === 'no');
	if (signedOut) {
		const name = agentName(signedOut);
		return { kind: 'signIn', targetId: signedOut.id, name, text: `${name} needs you: ${signedOut.signInNotice ?? 'sign in'}` };
	}
	const empty = agents.find(agent => needsAccount(agent, agents));
	if (empty) {
		return { kind: 'addAccount', targetId: empty.id, name: empty.displayName, text: `${empty.displayName} has no account yet` };
	}
	const rejected = providers.find((p) => p.enabled && p.keyStatus === 'rejected');
	if (rejected) {
		return {
			kind: 'keyRejected',
			targetId: rejected.id,
			name: rejected.displayName,
			text: `${rejected.displayName}: the key was rejected`,
		};
	}
	const failedAgent = agents.find((a) => a.visible && a.error);
	if (failedAgent) {
		const name = agentName(failedAgent);
		return { kind: 'error', targetId: failedAgent.id, name, text: `${name}: ${failedAgent.error}` };
	}
	const failedProvider = providers.find((p) => p.error);
	if (failedProvider) {
		return {
			kind: 'error',
			targetId: failedProvider.id,
			name: failedProvider.displayName,
			text: `${failedProvider.displayName}: ${failedProvider.error}`,
		};
	}
	// Updates are always worth a notice; an install only for an agent the user has added to the page.
	const available = agents.filter(a => !a.accountOf && !a.busy && a.install !== 'installing' && a.installAction
		&& (a.installAction.kind === 'update' || a.visible));
	const runtime = available.find(a => a.installAction!.kind === 'update') ?? available[0];
	if (runtime) {
		const action = runtime.installAction!;
		return { kind: action.kind, targetId: runtime.id, name: runtime.displayName,
			text: `${runtime.displayName}: ACP agent ${action.kind === 'update' ? 'update available' : 'available to install'} (${action.version})` };
	}
	return agentHost ? newAppsItem(agentHost) : undefined;
}

export function readyCountOf(agents: readonly AgentCardState[]): ReadyCount {
	const active = agents.filter(isActive);
	const needsSignIn = active.filter((a) => a.signedIn === 'no').length;
	const ready = active.filter((a) => a.signedIn !== 'no' && !a.error).length;
	return { ready, total: active.length, needsSignIn, needsAccount: agents.filter(agent => needsAccount(agent, agents)).length };
}
