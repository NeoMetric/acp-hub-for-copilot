/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { SUBAGENT_TOOL_NAMES, subagentToolsOf } from '../../../src/engine/agentRuns/subagentTools';

const MODELS = [
	{ id: 'claude/sonnet', agent: 'claude', name: 'Sonnet' },
	{ id: 'codex/gpt-6.1-sol', agent: 'codex', name: 'GPT Sol' },
];

function schemaOf(name: string): { properties: Record<string, { type?: string; enum?: string[] }>; required?: string[] } {
	const tool = subagentToolsOf(MODELS, []).find(candidate => candidate.name === name);
	return tool!.inputSchema as ReturnType<typeof schemaOf>;
}

describe('subagentToolsOf', () => {
	it('offers the five tools of the family with their parameter names', () => {
		const tools = subagentToolsOf(MODELS, []);

		expect(tools.map(tool => tool.name)).toEqual([...SUBAGENT_TOOL_NAMES]);
		expect(Object.keys(schemaOf('task').properties)).toEqual(['name', 'description', 'prompt', 'model', 'reasoning_effort', 'mode']);
		expect(schemaOf('task').properties.mode.enum).toEqual(['sync', 'background']);
		expect(Object.keys(schemaOf('read_agent').properties)).toEqual(['agent_id', 'since_turn', 'wait', 'timeout']);
		expect(Object.keys(schemaOf('write_agent').properties)).toEqual(['agent_id', 'message']);
		expect(Object.keys(schemaOf('list_agents').properties)).toEqual([]);
		expect(Object.keys(schemaOf('stop_agent').properties)).toEqual(['agent_id']);
	});

	it('requires a name, a description and a prompt of a task', () => {
		expect(schemaOf('task').required).toEqual(['name', 'description', 'prompt']);
		expect(schemaOf('read_agent').required).toEqual(['agent_id']);
		expect(schemaOf('write_agent').required).toEqual(['agent_id', 'message']);
		expect(schemaOf('stop_agent').required).toEqual(['agent_id']);
	});

	it('names each model in the task description, and those the agent reaches itself', () => {
		const description = subagentToolsOf(MODELS, ['claude/sonnet']).find(tool => tool.name === 'task')!.description;

		expect(description).toContain('claude/sonnet');
		expect(description).toContain('codex/gpt-6.1-sol');
		expect(description.split('\n').find(line => line.includes('claude/sonnet'))).toContain('own subagent tool');
		expect(description.split('\n').find(line => line.includes('codex/gpt-6.1-sol'))).not.toContain('own subagent tool');
	});
});
