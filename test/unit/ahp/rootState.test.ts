/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { RunService } from '../../../src/engine/agentRuns/RunService';
import { ContextWindows } from '../../../src/hosts/ahp/contextWindows';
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

	it('carries the saved window numbers', () => {
		const runs = {
			models: () => [
				{ id: 'claude/default', agent: 'claude', name: 'Default', maxInputTokens: 968000, maxOutputTokens: 32000 },
				{ id: 'codex/gpt', agent: 'codex', name: 'GPT' },
			],
		} as unknown as RunService;
		const windows = new ContextWindows();

		const [plain] = rootAgentsOf(runs);
		expect(plain.models[0]).toMatchObject({ maxPromptTokens: 968000, maxOutputTokens: 32000 });
		expect(plain.models[0]).not.toHaveProperty('maxContextWindow');
		expect(Object.keys(plain.models[1]).sort()).toEqual(['id', 'name', 'provider']);

		windows.learn('claude/default', 200000);
		const [learned] = rootAgentsOf(runs, windows);
		expect(learned.models[0]).toMatchObject({ maxPromptTokens: 968000, maxOutputTokens: 32000, maxContextWindow: 200000 });
		expect(learned.models[1]).not.toHaveProperty('maxContextWindow');
	});
});
