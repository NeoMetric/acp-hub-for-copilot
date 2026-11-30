/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { resolveModel, type PrefixOwner } from '../../core/accountNames';
import type { AgentAdapter } from '../../core/adapter';
import { acpModelValue } from '../chat/modelOptions';
import type { ChatService } from '../chat/ChatService';
import type { RunServiceDeps, RunTarget } from './RunService';

/** What a composition offers a run: the account prefixes and the chat service of each agent. */
export interface RunTargetSource {
	readonly adapters: readonly AgentAdapter[];
	prefixOwners(): PrefixOwner[];
	serviceOf(agentId: string): ChatService | undefined;
}

/** The target a model id (and the account it names) stands for. A key-based provider is no agent, so it is refused. */
export function resolveRunTarget(source: RunTargetSource, model: string, account?: string): RunTarget | { readonly error: string } {
	const hit = resolveModel(source.prefixOwners(), model, account);
	if (!hit) {
		return { error: account === undefined ? `Unknown model "${model}"; a model id looks like "<agentId>/<modelId>".` : `Unknown account "${account}" in model "${model}".` };
	}
	if (hit.owner.kind !== 'agent') {
		return { error: 'Runs need an agent, not a key-based provider.' };
	}
	const service = source.serviceOf(hit.owner.key);
	if (!service) {
		return { error: `Unknown agent "${hit.owner.key}" in model "${model}".` };
	}
	return { service, agentModel: acpModelValue(hit.model), key: hit.owner.key };
}

/** The agents a run can be opened on, with the presets each offers. */
export function runTargetsOf(source: RunTargetSource): ReturnType<RunServiceDeps['allTargets']> {
	return source.prefixOwners()
		.filter(owner => owner.kind === 'agent')
		.flatMap(owner => {
			const service = source.serviceOf(owner.key);
			return service ? [{ key: owner.key, displayName: owner.displayName, adapter: service.adapter }] : [];
		});
}