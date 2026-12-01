/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { BUILT_IN_PRESETS, clientToolsFor, enabledGroupsFor, presetsOf, type ToolCategory, type ToolGroupSpec } from '../../src/core/presets';

const groups: ToolGroupSpec[] = [
	{ id: 'read', label: 'Read', category: 'read' },
	{ id: 'grep', label: 'Grep', category: 'search' },
	{ id: 'edit', label: 'Edit', category: 'edit' },
	{ id: 'bash', label: 'Bash', category: 'execute' },
	{ id: 'task', label: 'Task', category: 'subagent' },
	{ id: 'todo', label: 'Todo', category: 'other' },
];

function tool(name: string, category: ToolCategory): { name: string; category: ToolCategory } {
	return { name, category };
}

describe('tool presets', () => {
	it('names the two built-in presets', () => {
		expect(BUILT_IN_PRESETS.map(preset => preset.id)).toEqual(['agent-tools', 'client-tools']);
	});

	it('offers agent-tools only to an agent that declares tool groups', () => {
		expect(presetsOf({})).toEqual(['client-tools']);
		expect(presetsOf({ toolGroups: groups })).toEqual(['agent-tools', 'client-tools']);
	});

	it('enables every group but execute, and but subagent unless the agent has native sub-agents', () => {
		const live = [{ category: 'execute' as const, liveExecute: true }];

		expect(enabledGroupsFor('agent-tools', { toolGroups: groups, nativeSubagents: true }, live)).toEqual(['read', 'grep', 'edit', 'task', 'todo']);
		expect(enabledGroupsFor('agent-tools', { toolGroups: groups }, live)).toEqual(['read', 'grep', 'edit', 'todo']);
	});

	it('agent-tools keeps the execute groups when no client tool is liveExecute', () => {
		const adapter = { toolGroups: [{ id: 'read', label: 'Read', category: 'read' as const }, { id: 'shell', label: 'Shell', category: 'execute' as const }] };

		expect(enabledGroupsFor('agent-tools', adapter, [{ category: 'execute' }])).toEqual(['read', 'shell']);
	});

	it('agent-tools leaves out the execute groups when a client tool is liveExecute', () => {
		const adapter = { toolGroups: [{ id: 'read', label: 'Read', category: 'read' as const }, { id: 'shell', label: 'Shell', category: 'execute' as const }] };

		expect(enabledGroupsFor('agent-tools', adapter, [{ category: 'execute', liveExecute: true }])).toEqual(['read']);
	});

	it('enables no group for client-tools', () => {
		expect(enabledGroupsFor('client-tools', { toolGroups: groups })).toEqual([]);
		expect(enabledGroupsFor('client-tools', {})).toEqual([]);
	});

	it('does not offer a preset the agent lacks, or one that does not exist', () => {
		expect(enabledGroupsFor('agent-tools', {})).toBeUndefined();
		expect(enabledGroupsFor('nope', { toolGroups: groups })).toBeUndefined();
	});

	it('drops the client tools an enabled group covers, and keeps every execute tool', () => {
		const [a, b, c, d] = [tool('a', 'read'), tool('b', 'execute'), tool('c', 'fetch'), tool('d', 'edit')];

		expect(clientToolsFor([groups[0], groups[2]], [a, b, c, d])).toEqual([b, c]);
		expect(clientToolsFor([groups[3]], [b])).toEqual([b]);
	});

	it('keeps every `other` client tool, which no group covers', () => {
		const misc = tool('misc', 'other');

		expect(clientToolsFor([groups[5], groups[0]], [misc, tool('a', 'read')])).toEqual([misc]);
	});

	it('keeps every client tool when no group is enabled', () => {
		const tools = [tool('a', 'read'), tool('b', 'execute')];

		expect(clientToolsFor([], tools)).toBe(tools);
	});
});
