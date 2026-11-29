/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentCardState, ProviderCardState } from './messages';

export interface AttentionItem {
	kind: 'signIn' | 'addAccount' | 'keyRejected' | 'error';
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

/** The one thing that most needs the user: a sign-in, an agent with no account, a rejected key, then an error. */
export function attentionOf(
	agents: readonly AgentCardState[],
	providers: readonly ProviderCardState[] = [],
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
	return undefined;
}

export function readyCountOf(agents: readonly AgentCardState[]): ReadyCount {
	const active = agents.filter(isActive);
	const needsSignIn = active.filter((a) => a.signedIn === 'no').length;
	const ready = active.filter((a) => a.signedIn !== 'no' && !a.error).length;
	return { ready, total: active.length, needsSignIn, needsAccount: agents.filter(agent => needsAccount(agent, agents)).length };
}
