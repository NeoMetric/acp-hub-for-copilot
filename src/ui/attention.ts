/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentCardState, ProviderCardState } from './messages';

export interface AttentionItem {
	kind: 'signIn' | 'keyRejected' | 'error';
	targetId: string;
	name: string;
	text: string;
}

export interface ReadyCount {
	ready: number;
	total: number;
	needsSignIn: number;
}

function agentName(agent: AgentCardState): string {
	return agent.accountName ? `${agent.displayName} · ${agent.accountName}` : agent.displayName;
}

function isActive(agent: AgentCardState): boolean {
	return agent.install === 'installed' && agent.enabled && agent.visible;
}

/** The one thing that most needs the user: a sign-in, then a rejected key, then an error. */
export function attentionOf(
	agents: readonly AgentCardState[],
	providers: readonly ProviderCardState[] = [],
): AttentionItem | undefined {
	const signedOut = agents.find((a) => isActive(a) && a.signedIn === 'no');
	if (signedOut) {
		const name = agentName(signedOut);
		return { kind: 'signIn', targetId: signedOut.id, name, text: `${name} needs you: sign in` };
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
	return { ready, total: active.length, needsSignIn };
}
