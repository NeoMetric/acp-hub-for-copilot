/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest';
import type { HubToolCall } from '../../../src/engine/agentRuns/hubToolGroups';
import { USAGE_TOOL, usageToolGroup } from '../../../src/engine/agentRuns/usageToolGroup';
import type { PlanUsageEntry } from '../../../src/engine/usage/planUsage';

const OFFER = { depth: 0, agentKey: 'mock', nativeSubagents: false, models: [] };
const CALL: HubToolCall = { runId: 'r', model: 'm', depth: 0, signal: new AbortController().signal, confirm: () => Promise.resolve(true) };
const ENTRIES: PlanUsageEntry[] = [{ account: 'a', status: 'ok', windows: [] }];

describe('usageToolGroup', () => {
	it('offers the usage tool at every depth', () => {
		const group = usageToolGroup(() => []);

		for (const depth of [0, 3]) {
			expect(group.toolsFor({ ...OFFER, depth })).toEqual([{
				name: USAGE_TOOL,
				description: 'Reports the plan limits of every account the hub serves: for each account, how much of each limit window is used and when it resets. Use it to choose a model or account with room left. Accounts without plan limits say so. Pass accounts to report only those account ids.',
				inputSchema: { type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' }, description: 'Account ids to report; every account when left out.' } } },
				readOnly: true,
			}]);
		}
		expect([group.id, group.label, group.required, group.names]).toEqual(['usage', 'Usage', false, ['usage']]);
	});

	it('answers with the reader\'s entries as JSON', async () => {
		const read = vi.fn(() => ENTRIES);

		const result = await usageToolGroup(read).call('usage', {}, CALL);

		expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(ENTRIES);
		expect(read).toHaveBeenCalledWith(undefined);
	});

	it('passes the accounts filter through', async () => {
		const read = vi.fn(() => ENTRIES);

		await usageToolGroup(read).call('usage', { accounts: ['a'] }, CALL);

		expect(read).toHaveBeenCalledWith(['a']);
	});

	it('refuses malformed accounts with an error result', async () => {
		const read = vi.fn(() => ENTRIES);
		const group = usageToolGroup(read);

		for (const accounts of ['a', [1]]) {
			expect((await group.call('usage', { accounts }, CALL)).isError).toBe(true);
		}
		expect(read).not.toHaveBeenCalled();
	});
});
