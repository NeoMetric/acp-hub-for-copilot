/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { RunService } from '../../../src/engine/agentRuns/RunService';
import { HUB_PROVIDER, rootAgentsOf } from '../../../src/hosts/ahp/rootState';

describe('the AHP root agents', () => {
	it('offers one ACP Hub agent holding every model under its prefix', () => {
		const runs = {
			models: () => [
				{ id: 'claude/sonnet', agent: 'claude', name: 'Sonnet' },
				{ id: 'codex/gpt-6', agent: 'codex', name: 'GPT-6' },
				{ id: 'claude-2/opus', agent: 'claude-2', name: 'Opus' },
			],
		} as unknown as RunService;

		expect(HUB_PROVIDER).toBe('hub');
		expect(rootAgentsOf(runs)).toEqual([{
			provider: 'hub', displayName: 'ACP Hub', description: '',
			models: [
				{ id: 'claude/sonnet', name: 'claude/Sonnet', provider: 'hub' },
				{ id: 'codex/gpt-6', name: 'codex/GPT-6', provider: 'hub' },
				{ id: 'claude-2/opus', name: 'claude-2/Opus', provider: 'hub' },
			],
		}]);
	});
});
