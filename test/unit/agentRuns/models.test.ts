/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { runModelsOf } from '../../../src/hosts/vscode/agentRuns/models';
import type { ModelWire, RunOptionsWire } from '../../../src/hosts/http/wire';

function model(id: string, account?: string): ModelWire {
	return { id, object: 'model', created: 1, owned_by: 'x', acp: account === undefined ? undefined : { name: id, family: 'f', version: '1', maxInputTokens: 1, maxOutputTokens: 1, toolCalling: true, imageInput: false, efforts: [], account } };
}

const OPTIONS: RunOptionsWire = { presets: [], agents: [{ key: 'claude', displayName: 'Claude', presets: ['agent-tools'] }] };

describe('runModelsOf', () => {
	it('keeps the models of an agent that offers runs, and drops the rest', () => {
		const kept = model('claude/sonnet', 'claude');

		expect(runModelsOf([kept, model('openrouter/x', 'openrouter'), model('plain'), model('noacp', undefined)], OPTIONS)).toEqual([kept]);
	});
});
