/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { isHubCall } from '../../../src/engine/agentRuns/clientToolCalls';
import { registryAgentOf } from '../../../src/core/registry';

const INPUT = { name: 'check', model: 'claude/haiku', prompt: 'Say hi.' };

describe('isHubCall', () => {
	it('matches a call whose shown input carries arguments the agent adds and keeps from the tool', () => {
		const shown = { ...INPUT, toolSummary: 'Start a session', toolAction: 'Starting' };

		expect(isHubCall('mcp_hub_task', 'mcp_{server}_{tool}', 'task', shown, INPUT, ['toolSummary', 'toolAction'])).toBe(true);
		expect(isHubCall('mcp_hub_task', 'mcp_{server}_{tool}', 'task', shown, INPUT)).toBe(false);
		expect(isHubCall('mcp_hub_task', 'mcp_{server}_{tool}', 'task', { ...shown, prompt: 'Other.' }, INPUT, ['toolSummary', 'toolAction'])).toBe(false);
	});

	it('knows the arguments Antigravity adds to an MCP call', () => {
		expect(registryAgentOf('google')?.mcpToolInputExtras).toEqual(['toolSummary', 'toolAction']);
	});
});
