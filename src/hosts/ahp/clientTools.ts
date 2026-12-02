/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunClientToolWire, RunReplyWire } from '../http/wire';
import type { SessionState, ToolDefinition } from './protocol';

type ToolResult = Extract<RunReplyWire, { toolResult: unknown }>['toolResult'];

/**
 * The tools a client lists, as a run's client tools. None is marked `liveExecute`: AHP tools carry
 * no category, and that flag would switch off the agent's own shell.
 */
export function clientToolsOf(tools: readonly ToolDefinition[] | undefined): RunClientToolWire[] {
	const seen = new Set<string>();
	const wire: RunClientToolWire[] = [];
	for (const tool of tools ?? []) {
		if (seen.has(tool.name)) {
			continue;
		}
		seen.add(tool.name);
		wire.push({
			name: tool.name,
			description: tool.description ?? tool.title ?? tool.name,
			inputSchema: tool.inputSchema ?? { type: 'object' },
			category: 'other',
		});
	}
	return wire;
}

/** The tools of the clients active in a session. */
export function activeToolsOf(session: SessionState | undefined): ToolDefinition[] {
	return (session?.activeClients ?? []).flatMap(client => client.tools ?? []);
}

/** The client that provides a tool, when one is still active. */
export function ownerOfTool(session: SessionState | undefined, name: string): string | undefined {
	return (session?.activeClients ?? []).find(client => (client.tools ?? []).some(tool => tool.name === name))?.clientId;
}

/** What a client's `chat/toolCallComplete` result says, as the tool result the agent gets. */
export function toolResultOf(result: { success: boolean; content?: Array<{ type: string; text?: string }>; error?: { message: string } }): ToolResult {
	const content: ToolResult['content'] = [];
	for (const block of result.content ?? []) {
		if (block.type === 'text' && typeof block.text === 'string') {
			content.push({ type: 'text', text: block.text });
		}
	}
	if (content.length === 0 && result.error?.message) {
		content.push({ type: 'text', text: result.error.message });
	}
	return { content, isError: !result.success };
}
