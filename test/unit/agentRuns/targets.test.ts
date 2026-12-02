/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { PrefixOwner } from '../../../src/core/accountNames';
import type { RunAgent } from '../../../src/engine/agentRuns/nativeAgents';
import { resolveRunTarget, type RunTargetSource } from '../../../src/engine/agentRuns/targets';

const owner = (key: string): PrefixOwner => ({ key, kind: 'agent', group: key, base: key, name: '', displayName: key, prefix: key, aliases: [] });

function sourceOf(agents: Record<string, RunAgent>): RunTargetSource {
	return { adapters: [], prefixOwners: () => Object.keys({ ...agents, google: 0 }).map(owner), agentOf: id => agents[id] };
}

describe('resolveRunTarget', () => {
	it('hands back the agent of the model', () => {
		const agent = { adapter: {}, enabled: true } as RunAgent;

		expect(resolveRunTarget(sourceOf({ claude: agent }), 'claude/sonnet')).toEqual({ agent, agentModel: 'sonnet', key: 'claude' });
	});

	it('names an agent that has no AHP process', () => {
		expect(resolveRunTarget(sourceOf({}), 'google/x')).toEqual({ error: 'Unknown agent "google" in model "google/x".' });
	});
});
