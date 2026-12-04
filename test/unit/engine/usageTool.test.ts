/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest';
import { CHAT_USAGE_TOOL, answerUsage, chatUsageToolDef } from '../../../src/engine/chat/usageTool';
import type { PlanUsageEntry } from '../../../src/engine/usage/planUsage';

const ENTRIES: PlanUsageEntry[] = [{ account: 'a', status: 'ok', windows: [] }];

describe('chat usage tool', () => {
	it('defines the read-only usage tool', () => {
		expect(CHAT_USAGE_TOOL).toBe('usage');
		expect(chatUsageToolDef).toEqual({
			name: 'usage',
			description: 'Reports the plan limits of every account the hub serves: for each account, how much of each limit window is used and when it resets. Use it to choose a model or account with room left. Accounts without plan limits say so. Pass accounts to report only those account ids.',
			inputSchema: { type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' }, description: 'Account ids to report; every account when left out.' } } },
			readOnly: true,
		});
	});

	it('answers with the reader\'s entries as JSON', () => {
		const read = vi.fn(() => ENTRIES);

		const result = answerUsage(read, {});

		expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(ENTRIES);
		expect(read).toHaveBeenCalledWith(undefined);
	});

	it('passes the accounts filter through', () => {
		const read = vi.fn(() => ENTRIES);

		answerUsage(read, { accounts: ['a'] });

		expect(read).toHaveBeenCalledWith(['a']);
	});

	it('refuses malformed accounts with an error result', () => {
		const read = vi.fn(() => ENTRIES);

		for (const accounts of ['a', [1]]) {
			expect(answerUsage(read, { accounts }).isError).toBe(true);
		}
		expect(read).not.toHaveBeenCalled();
	});
});
