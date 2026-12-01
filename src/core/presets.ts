/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentAdapter } from './adapter';

/** What kind of work a tool does. A preset is decided on categories alone, never on a tool's name. */
export type ToolCategory = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'subagent' | 'other';

/** One group of an agent's own tools, switched on or off as a unit. */
export interface ToolGroupSpec {
	readonly id: string;
	readonly label: string;
	readonly category: ToolCategory;
}

/** The preset that lets the agent use its own tools. */
export const AGENT_TOOLS_PRESET = 'agent-tools';

/** The preset that offers only the client's tools. */
export const CLIENT_TOOLS_PRESET = 'client-tools';

export interface BuiltInPreset {
	readonly id: string;
	readonly name: string;
}

export const BUILT_IN_PRESETS: readonly BuiltInPreset[] = [
	{ id: AGENT_TOOLS_PRESET, name: 'Agent tools' },
	{ id: CLIENT_TOOLS_PRESET, name: 'Client tools' },
];

/** The presets an agent offers: client-tools always; agent-tools only when it declares tool groups. */
export function presetsOf(adapter: Pick<AgentAdapter, 'toolGroups'>): string[] {
	return adapter.toolGroups?.length ? [AGENT_TOOLS_PRESET, CLIENT_TOOLS_PRESET] : [CLIENT_TOOLS_PRESET];
}

/**
 * The tool groups a preset enables, or undefined when the agent does not offer that preset.
 * Agent tools leaves out the `execute` groups only when a client tool is `liveExecute`, which
 * the client's own terminal then serves, and the `subagent` groups of an agent without native
 * sub-agents.
 */
export function enabledGroupsOf(
	presetId: string,
	adapter: Pick<AgentAdapter, 'toolGroups' | 'nativeSubagents'>,
	clientTools: ReadonlyArray<{ readonly category: ToolCategory; readonly liveExecute?: boolean }> = [],
): ToolGroupSpec[] | undefined {
	if (!presetsOf(adapter).includes(presetId)) {
		return undefined;
	}
	if (presetId === CLIENT_TOOLS_PRESET) {
		return [];
	}
	const liveTerminal = clientTools.some(tool => tool.liveExecute === true);
	return (adapter.toolGroups ?? []).filter(group => (group.category !== 'execute' || !liveTerminal) && (group.category !== 'subagent' || adapter.nativeSubagents === true));
}

/** The ids of the groups {@link enabledGroupsOf} names, or undefined when the agent does not offer that preset. */
export function enabledGroupsFor(
	presetId: string,
	adapter: Pick<AgentAdapter, 'toolGroups' | 'nativeSubagents'>,
	clientTools: ReadonlyArray<{ readonly category: ToolCategory; readonly liveExecute?: boolean }> = [],
): string[] | undefined {
	return enabledGroupsOf(presetId, adapter, clientTools)?.map(group => group.id);
}

/** The client tools to offer beside those groups: a tool whose category an enabled group covers is dropped. Every `execute` tool is kept, and so is every `other` tool: `other` is the catch-all, so no group covers it. */
export function clientToolsFor<T extends { readonly category: ToolCategory }>(enabled: readonly ToolGroupSpec[], clientTools: readonly T[]): T[] {
	if (enabled.length === 0) {
		return clientTools as T[];
	}
	const covered = new Set<ToolCategory>(enabled.map(group => group.category));
	return clientTools.filter(tool => tool.category === 'execute' || tool.category === 'other' || !covered.has(tool.category));
}
