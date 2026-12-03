/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { RunService } from '../../../src/engine/agentRuns/RunService';
import { ContextWindows } from '../../../src/hosts/ahp/contextWindows';
import { HUB_PROVIDER, rootAgentsOf } from '../../../src/hosts/ahp/rootState';

describe('the AHP root agents', () => {
	it('publishes each model\'s reported reasoning choices for any agent', () => {
		const efforts = [{ value: 'low', label: 'Low', description: 'Fast' }, { value: 'high', label: 'High', description: 'Deep' }];
		const runs = { models: () => ['claude', 'codex', 'google'].map(agent => ({ id: `${agent}/m`, agent, name: 'M', efforts })) } as unknown as RunService;
		for (const model of rootAgentsOf(runs)[0].models) {
			expect(model.configSchema).toEqual({ type: 'object', properties: {
				thinkingLevel: { type: 'string', title: 'Reasoning Effort', enum: ['low', 'high'], enumLabels: ['Low', 'High'], enumDescriptions: ['Fast', 'Deep'] },
			} });
		}
	});
	it('advertises multipleChats on the hub agent', () => {
		const runs = { models: () => [] } as unknown as RunService;
		expect(rootAgentsOf(runs)[0].capabilities).toEqual({ multipleChats: {} });
	});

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
			provider: 'hub', displayName: 'ACP Hub', description: '', capabilities: { multipleChats: {} },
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

	it('says which models take images', () => {
		const runs = { models: () => [
			{ id: 'a/eyes', agent: 'a', name: 'Eyes', imageInput: true },
			{ id: 'a/blind', agent: 'a', name: 'Blind', imageInput: false },
			{ id: 'a/unknown', agent: 'a', name: 'Unknown' },
		] } as unknown as RunService;
		const [eyes, blind, unknown] = rootAgentsOf(runs)[0].models;
		expect(eyes.supportsVision).toBe(true);
		expect(blind.supportsVision).toBe(false);
		expect(unknown).not.toHaveProperty('supportsVision');
	});

	it('keeps the reported default effort, without inventing choices for models with none', () => {
		const runs = { models: () => [
			{ id: 'a/m', agent: 'a', name: 'M', defaultEffort: 'high', efforts: [{ value: 'high', label: 'High', description: 'Deep' }] },
			{ id: 'a/plain', agent: 'a', name: 'Plain', efforts: [] },
		] } as unknown as RunService;
		const [model, plain] = rootAgentsOf(runs)[0].models;
		expect(model.configSchema?.properties.thinkingLevel.default).toBe('high');
		expect(plain).not.toHaveProperty('configSchema');
	});
});
