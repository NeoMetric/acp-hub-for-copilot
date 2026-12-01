/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAdapter } from '../../../src/core/adapter';
import type { RunClientToolWire, RunContentBlockWire, RunEventWire } from '../../../src/hosts/http/wire';
import type { RunService } from '../../../src/engine/agentRuns/RunService';
import { closeServers, mockAdapter, start, type RunningServer } from './serverHarness';

afterEach(closeServers);

function text(value: string): RunContentBlockWire[] {
	return [{ type: 'text', text: value }];
}

function messageOf(events: readonly RunEventWire[]): string {
	return events.flatMap(event => {
		const update = event.type === 'update' ? event.update as { sessionUpdate?: string; content?: { text?: string } } : undefined;
		return update?.sessionUpdate === 'agent_message_chunk' && update.content?.text ? [update.content.text] : [];
	}).join('');
}

async function turnOf(runs: RunService, runId: string, prompt: string): Promise<RunEventWire[]> {
	const events: RunEventWire[] = [];
	await runs.prompt(runId, { prompt: text(prompt) }, event => events.push(event), new AbortController().signal);
	return events;
}

async function open(adapter: AgentAdapter = mockAdapter(), clientTools: RunClientToolWire[] = [], depth?: number): Promise<{ server: RunningServer; runId: string }> {
	const server = await start([{ adapter }]);
	const created = await server.runs.create({ model: `${adapter.id}/mock-1`, cwd: server.root, preset: 'client-tools', clientTools }, depth === undefined ? undefined : { depth });
	return { server, runId: created.runId };
}

const NEVER = new AbortController().signal;

describe('the task tool', () => {
	it('a sync task opens a child run on the parent\'s agent and returns its answer', async () => {
		const { server, runId } = await open();

		const result = await server.runs.subagents.call(runId, 'task', { name: 'worker', description: 'Says hello', prompt: 'hello' }, NEVER);

		expect(result).toMatchObject({ content: [{ type: 'text', text: 'hello' }] });
		expect(result.isError).toBeFalsy();
		const [child] = server.runs.subagents.childrenOf(runId);
		expect(child).toMatchObject({ name: 'worker', model: 'mock/mock-1', status: 'idle' });
		const log = server.runs.read(child.id);
		expect(log).toMatchObject({ agent: 'mock', model: 'mock/mock-1', preset: 'client-tools' });
		expect(log?.entries[0]).toMatchObject({ type: 'prompt', prompt: [{ type: 'text', text: 'hello' }] });
	});

	it('a run at the depth limit is offered no family tools', async () => {
		const root = await open();
		const deep = await open(mockAdapter(), [], 2);

		const rootTools = JSON.parse(messageOf(await turnOf(root.server.runs, root.runId, 'tools'))) as Array<{ name: string }>;
		const deepTools = JSON.parse(messageOf(await turnOf(deep.server.runs, deep.runId, 'tools'))) as Array<{ name: string }>;

		expect(rootTools.map(tool => tool.name).sort()).toEqual(['list_agents', 'read_agent', 'stop_agent', 'task', 'write_agent']);
		expect(deepTools).toEqual([]);
	});

	it('a client tool named like a hub tool is dropped', async () => {
		const clash: RunClientToolWire = { name: 'task', description: 'The client\'s own task', inputSchema: { type: 'object' }, category: 'other' };
		const other: RunClientToolWire = { name: 'do_a_thing', description: 'Does a thing', inputSchema: { type: 'object' }, category: 'other' };
		const { server, runId } = await open(mockAdapter(), [clash, other]);

		const tools = JSON.parse(messageOf(await turnOf(server.runs, runId, 'tools'))) as Array<{ name: string; description: string }>;

		expect(tools.map(tool => tool.name).sort()).toEqual(['do_a_thing', 'list_agents', 'read_agent', 'stop_agent', 'task', 'write_agent']);
		expect(tools.find(tool => tool.name === 'task')?.description).not.toContain('The client\'s own task');
	});

	it('refuses a task that lacks its prompt, and a depth beyond the limit', async () => {
		const { server, runId } = await open();
		const deep = await open(mockAdapter(), [], 2);

		const missing = await server.runs.subagents.call(runId, 'task', { name: 'x', description: 'y' }, NEVER);
		const tooDeep = await deep.server.runs.subagents.call(deep.runId, 'task', { name: 'x', description: 'y', prompt: 'hello' }, NEVER);

		expect(missing.isError).toBe(true);
		expect(tooDeep.isError).toBe(true);
	});
});
