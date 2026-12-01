/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentAdapter } from '../../core/adapter';
import { TOOL_SERVER_NAME } from '../../core/toolServer';
import { CATALOG_CALL_TARGET, CATALOG_CALL_TOOL } from '../mcp/toolCatalog';

function nameOf(template: string | undefined, tool: string): string {
	return template ? template.replace('{server}', TOOL_SERVER_NAME).replace('{tool}', tool) : tool;
}

/** Whether `toolName` is the catalog's call tool, through which an agent that sees only the catalog runs a client tool. */
export function isCatalogCall(toolName: string | undefined, template: string | undefined): boolean {
	return toolName !== undefined && toolName === nameOf(template, CATALOG_CALL_TOOL);
}

/**
 * The client tool a tool call of the agent is for: the one whose name, put through the agent's
 * template for MCP tool names, equals `toolName`. Without a template the plain name is used. A
 * call of the catalog's call tool is for the client tool its `rawInput` names, when the run has it.
 */
export function clientToolOf(toolName: string | undefined, template: string | undefined, clientTools: readonly string[], rawInput?: unknown): string | undefined {
	if (toolName === undefined) {
		return undefined;
	}
	if (isCatalogCall(toolName, template)) {
		const target = (rawInput as Record<string, unknown> | null | undefined)?.[CATALOG_CALL_TARGET];
		return typeof target === 'string' ? clientTools.find(tool => tool === target) : undefined;
	}
	return clientTools.find(tool => nameOf(template, tool) === toolName);
}

/** The name of the tool a `tool_call` update is for: what the adapter reads from it, else its name, else its title. */
export function agentToolNameOf(adapter: Pick<AgentAdapter, 'toolNameOf'>, update: Readonly<Record<string, unknown>>): string | undefined {
	const own = adapter.toolNameOf?.(update);
	if (own !== undefined) {
		return own;
	}
	if (typeof update.name === 'string') {
		return update.name;
	}
	return typeof update.title === 'string' ? update.title : undefined;
}
