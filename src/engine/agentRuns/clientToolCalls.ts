/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isDeepStrictEqual } from 'node:util';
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

/** The input an agent shows of a call, without the arguments it adds there and does not pass to the tool. */
function withoutExtras(rawInput: unknown, extras: readonly string[]): unknown {
	if (extras.length === 0 || typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
		return rawInput;
	}
	return Object.fromEntries(Object.entries(rawInput).filter(([key]) => !extras.includes(key)));
}

/**
 * Whether a tool call of the agent is a call of the hub tool `name` with `input`: the agent names it
 * as it renders the tool, or reaches it through the catalog's call tool, with an equal input. The
 * `extras` the agent adds to the input it shows are left out of the comparison.
 */
export function isHubCall(toolName: string | undefined, template: string | undefined, name: string, rawInput: unknown, input: unknown, extras: readonly string[] = []): boolean {
	rawInput = withoutExtras(rawInput, extras);
	if (toolName === undefined) {
		return false;
	}
	if (isCatalogCall(toolName, template)) {
		const raw = rawInput as Record<string, unknown> | null | undefined;
		if (raw?.[CATALOG_CALL_TARGET] !== name || typeof raw.argumentsJson !== 'string') {
			return false;
		}
		try {
			return isDeepStrictEqual(JSON.parse(raw.argumentsJson), input);
		} catch {
			return false;
		}
	}
	return toolName === nameOf(template, name) && isDeepStrictEqual(rawInput, input);
}