/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef } from '../model/chat';
import type { EffortWire } from '../../hosts/http/wire';

/** The tools every run's agent is given to start and steer subagents. */
export const SUBAGENT_TOOL_NAMES = ['task', 'read_agent', 'write_agent', 'list_agents', 'stop_agent'] as const;

export function isSubagentTool(name: string): boolean {
	return (SUBAGENT_TOOL_NAMES as readonly string[]).includes(name);
}

/** A model a subagent may run on. */
export interface SubagentModel {
	readonly id: string;
	readonly agent: string;
	readonly name: string;
	readonly maxInputTokens?: number;
	readonly maxOutputTokens?: number;
	readonly imageInput?: boolean;
	readonly efforts?: readonly EffortWire[];
	readonly defaultEffort?: string;
}

function modelLines(models: ReadonlyArray<SubagentModel>, nativeReach: readonly string[]): string {
	if (models.length === 0) {
		return 'Leave `model` out to use your own model.';
	}
	const lines = models.map(model => `- ${model.id} (${model.name}, agent ${model.agent})${nativeReach.includes(model.id) ? '; your own subagent tool reaches this model too' : ''}`);
	return `Leave \`model\` out to use your own model. Models you can name, by id:\n${lines.join('\n')}`;
}

/**
 * The subagent tools for one run. The `task` description lists the models a child may run on, and
 * those the agent's own subagent tool reaches as well.
 */
export function subagentToolsOf(models: ReadonlyArray<SubagentModel>, nativeReach: readonly string[]): ToolDef[] {
	const agentId = { type: 'string', description: 'The agent_id of a subagent of this run.' };
	return [
		{
			name: 'task',
			description: [
				'Start a subagent that works on a task in its own run, in the same folder, with its own tools. It returns the subagent\'s final answer.',
				'With mode "background" it returns an agent_id at once and the subagent runs on; you are told when it finishes, and read_agent returns its answer.',
				'A subagent knows nothing of your conversation, so the prompt must hold everything it needs.',
				modelLines(models, nativeReach),
			].join('\n'),
			inputSchema: {
				type: 'object',
				properties: {
					name: { type: 'string', description: 'A short name for the subagent.' },
					description: { type: 'string', description: 'A few words on what the subagent does.' },
					prompt: { type: 'string', description: 'The full instruction for the subagent.' },
					model: { type: 'string', description: 'The id of the model to run on. Defaults to your own.' },
					reasoning_effort: { type: 'string', description: 'The reasoning effort of the model, such as low, medium or high, when it has levels.' },
					mode: { type: 'string', enum: ['sync', 'background'], description: 'sync waits for the answer; background returns at once. Defaults to sync.' },
				},
				required: ['name', 'description', 'prompt'],
			},
		},
		{
			name: 'read_agent',
			description: 'Read a subagent of this run: its status (running, idle, completed, failed or cancelled) and its turns, each with its prompt and its final reply. With wait, it blocks until the subagent is no longer running or the timeout passes.',
			inputSchema: {
				type: 'object',
				properties: {
					agent_id: agentId,
					since_turn: { type: 'number', description: 'How many turns you have already read; only later turns are returned.' },
					wait: { type: 'boolean', description: 'Wait for a running subagent to finish.' },
					timeout: { type: 'number', description: 'Seconds to wait, 30 by default and 180 at most.' },
				},
				required: ['agent_id'],
			},
		},
		{
			name: 'write_agent',
			description: 'Send an idle subagent its next prompt. It keeps its context and starts a new turn; a running subagent cannot take one.',
			inputSchema: {
				type: 'object',
				properties: { agent_id: agentId, message: { type: 'string', description: 'The next prompt for the subagent.' } },
				required: ['agent_id', 'message'],
			},
		},
		{
			name: 'list_agents',
			description: 'List the subagents of this run with their ids, names, statuses and models.',
			inputSchema: { type: 'object', properties: {} },
		},
		{
			name: 'stop_agent',
			description: 'Stop a running subagent.',
			inputSchema: { type: 'object', properties: { agent_id: agentId }, required: ['agent_id'] },
		},
	];
}
