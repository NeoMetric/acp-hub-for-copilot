/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef, ToolResult } from '../model/chat';
import type { PlanUsageEntry } from '../usage/planUsage';
import type { HubToolGroup } from './hubToolGroups';

export const USAGE_TOOL = 'usage';

const DEFINITION: ToolDef = {
	name: USAGE_TOOL,
	description: 'Reports the plan limits of every account the hub serves: for each account, how much of each limit window is used and when it resets. Use it to choose a model or account with room left. Accounts without plan limits say so. Pass accounts to report only those account ids.',
	inputSchema: { type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' }, description: 'Account ids to report; every account when left out.' } } },
	readOnly: true,
};

function errorResult(text: string): ToolResult {
	return { content: [{ type: 'text', text }], isError: true };
}

/** The switchable Usage group: one read-only tool that reports every account's plan limits. */
export function usageToolGroup(read: (only?: readonly string[]) => readonly PlanUsageEntry[]): HubToolGroup {
	return {
		id: 'usage',
		label: 'Usage',
		required: false,
		names: [USAGE_TOOL],
		toolsFor: () => [DEFINITION],
		call(name, input) {
			if (name !== USAGE_TOOL) {
				return Promise.resolve(errorResult(`Unknown tool "${name}".`));
			}
			const accounts = (input as { accounts?: unknown } | null | undefined)?.accounts;
			if (accounts !== undefined && (!Array.isArray(accounts) || accounts.some(id => typeof id !== 'string'))) {
				return Promise.resolve(errorResult('accounts must be an array of account id strings.'));
			}
			const entries = read(accounts as readonly string[] | undefined);
			return Promise.resolve({ content: [{ type: 'text', text: JSON.stringify(entries) }] });
		},
	};
}
