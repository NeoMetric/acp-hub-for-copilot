/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef, ToolResult } from '../model/chat';
import type { PlanUsageEntry } from '../usage/planUsage';

export const CHAT_USAGE_TOOL = 'usage';

export const chatUsageToolDef: ToolDef = {
	name: CHAT_USAGE_TOOL,
	description: 'Reports the plan limits of every account the hub serves: for each account, how much of each limit window is used and when it resets. Use it to choose a model or account with room left. Accounts without plan limits say so. Pass accounts to report only those account ids.',
	inputSchema: { type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' }, description: 'Account ids to report; every account when left out.' } } },
	readOnly: true,
};

/** Answers a call of the usage tool; malformed input comes back as an error result, never a throw. */
export function answerUsage(read: (only?: readonly string[]) => readonly PlanUsageEntry[], input: unknown): ToolResult {
	const accounts = (input as { accounts?: unknown } | null | undefined)?.accounts;
	if (accounts !== undefined && (!Array.isArray(accounts) || accounts.some(id => typeof id !== 'string'))) {
		return { content: [{ type: 'text', text: 'accounts must be an array of account id strings.' }], isError: true };
	}
	return { content: [{ type: 'text', text: JSON.stringify(read(accounts as readonly string[] | undefined)) }] };
}
