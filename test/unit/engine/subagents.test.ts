/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAdapter } from '../../../src/core/adapter';
import type { RunClientToolWire, RunContentBlockWire, RunEventWire } from '../../../src/hosts/http/wire';
import type { RunService } from '../../../src/engine/agentRuns/RunService';
import type { Child } from '../../../src/engine/agentRuns/SubagentService';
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

const SESSION_TOOLS = ['create_session', 'get_current_session', 'list_sessions', 'list_models', 'send_message', 'get_session_context', 'rename_chat', 'archive_chat', 'delete_session'];

/** A mock agent whose name gives its tools the rendered names of a real agent, so a hub call can be matched to its tool call. */
function named(): AgentAdapter {
	return mockAdapter({ id: 'claude' });
}

/** The prompt that has the mock agent call a hub tool, as a real agent does. */
function calling(name: string, args: Record<string, unknown>): string {
	return `emit:${JSON.stringify([{ call: { name, arguments: args } }])}`;
}

const ASK: Record<string, unknown> = { toolCallId: 'c1', title: 'Write a.txt', kind: 'edit' };

interface Streamed {
	readonly events: RunEventWire[];
	readonly done: Promise<void>;
}

function streamOf(runs: RunService, runId: string, prompt: string): Streamed {
	const events: RunEventWire[] = [];
	return { events, done: runs.prompt(runId, { prompt: text(prompt) }, event => events.push(event), new AbortController().signal) };
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const value = read();
		if (value !== undefined) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}.`);
		}
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

type ChildEvent = Extract<RunEventWire, { type: 'child' }>;

function childEvents(events: readonly RunEventWire[]): ChildEvent[] {
	return events.filter((event): event is ChildEvent => event.type === 'child');
}

function childRequest(events: readonly RunEventWire[]): { agentId: string; id: string } | undefined {
	for (const event of childEvents(events)) {
		if (event.event.type === 'request' && event.event.request.kind === 'permission') {
			return { agentId: event.agentId, id: event.event.request.id };
		}
	}
	return undefined;
}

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

		// The harness's server hosts the AHP path, whose Sessions group offers its tools to a top-level run.
		expect(rootTools.map(tool => tool.name).sort()).toEqual(['list_agents', 'read_agent', 'stop_agent', 'task', 'task_complete', 'write_agent', ...SESSION_TOOLS].sort());
		expect(deepTools.map(tool => tool.name)).toEqual(['task_complete']);
	});

	it('a client tool named like a hub tool is dropped', async () => {
		const clash: RunClientToolWire = { name: 'task', description: 'The client\'s own task', inputSchema: { type: 'object' }, category: 'other' };
		const other: RunClientToolWire = { name: 'do_a_thing', description: 'Does a thing', inputSchema: { type: 'object' }, category: 'other' };
		const { server, runId } = await open(mockAdapter(), [clash, other]);

		const tools = JSON.parse(messageOf(await turnOf(server.runs, runId, 'tools'))) as Array<{ name: string; description: string }>;

		expect(tools.map(tool => tool.name).sort()).toEqual(['do_a_thing', 'list_agents', 'read_agent', 'stop_agent', 'task', 'task_complete', 'write_agent', ...SESSION_TOOLS].sort());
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

describe('a child in the parent\'s stream', () => {
	it('a child\'s updates arrive wrapped with the task call\'s id', async () => {
		const { server, runId } = await open(named());

		const turn = streamOf(server.runs, runId, calling('task', { name: 'worker', description: 'Says hello', prompt: 'hello' }));
		await turn.done;

		const call = turn.events.flatMap(event => event.type === 'update' && event.update.sessionUpdate === 'tool_call' ? [String(event.update.toolCallId)] : [])[0];
		const [child] = server.runs.subagents.childrenOf(runId);
		const wrapped = childEvents(turn.events);
		expect(wrapped.length).toBeGreaterThan(0);
		expect(wrapped.every(event => event.agentId === child.id && event.toolCallId === call)).toBe(true);
		expect(messageOf(wrapped.map(event => event.event))).toBe('hello');
		expect(wrapped.at(-1)?.event).toEqual({ type: 'end', stopReason: 'end_turn' });
		const completion = turn.events.find(event => event.type === 'update' && event.update.toolCallId === call && event.update.status === 'completed');
		expect(completion).toMatchObject({ subagent: { name: 'worker', model: 'claude/mock-1' } });
	});

	it('a child\'s permission request reaches the parent stream, and a reply on the child\'s run answers it', async () => {
		const { server, runId } = await open(named());

		const turn = streamOf(server.runs, runId, calling('task', { name: 'worker', description: 'Asks', prompt: `emit:${JSON.stringify([{ permission: ASK }])}` }));
		const request = await until(() => childRequest(turn.events), 'the child\'s permission request');
		expect(request.id.startsWith(`${request.agentId}:`)).toBe(true);
		expect(server.runs.reply(runId, { id: request.id, permission: { optionId: 'allow_once' } })).toBe(false);
		expect(server.runs.reply(request.agentId, { id: request.id, permission: { optionId: 'allow_once' } })).toBe(true);
		await turn.done;

		const [child] = server.runs.subagents.childrenOf(runId);
		expect(child.id).toBe(request.agentId);
		expect(child.turns[0].reply).toContain('allow_once');
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('updates of a read_agent call carry hubTool, and those of other calls do not', async () => {
		const { server, runId } = await open(named());

		const turn = streamOf(server.runs, runId, calling('read_agent', { agent_id: 'nobody' }));
		await turn.done;

		const updates = turn.events.flatMap(event => event.type === 'update' && typeof event.update.toolCallId === 'string' ? [event] : []);
		expect(updates.length).toBeGreaterThan(1);
		expect(updates.every(event => event.type === 'update' && event.hubTool === 'read_agent')).toBe(true);
		const text = turn.events.filter(event => event.type === 'update' && event.update.sessionUpdate === 'agent_message_chunk');
		expect(text.every(event => event.type === 'update' && event.hubTool === undefined)).toBe(true);
	});

	it('a child\'s events are kept in the parent\'s log', async () => {
		const { server, runId } = await open(named());

		await streamOf(server.runs, runId, calling('task', { name: 'worker', description: 'Says hello', prompt: 'hello' })).done;

		const kept = (server.runs.read(runId)?.entries ?? []).filter(entry => entry.type === 'child');
		const [child] = server.runs.subagents.childrenOf(runId);
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.every(entry => entry.type === 'child' && entry.agentId === child.id && entry.turn === 1)).toBe(true);
		expect(kept.some(entry => entry.type === 'child' && entry.event.type === 'end')).toBe(true);
	});
});
/** A child that waits on its client's permission, so it stays running until the test answers it. */
const HOLD = `emit:${JSON.stringify([{ permission: ASK }])}`;

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content.map(part => part.text ?? '').join('');
}

async function background(server: RunningServer, runId: string, name: string, prompt = HOLD): Promise<Child> {
	const result = await server.runs.subagents.call(runId, 'task', { name, description: 'Works', prompt, mode: 'background' }, NEVER);
	const id = /agent_id: ([0-9a-f-]+)\./.exec(textOf(result))?.[1];
	return server.runs.subagents.childrenOf(runId).find(child => child.id === id)!;
}

/** Answers the permission a held child waits on, once it asks. */
async function release(server: RunningServer, child: Child): Promise<void> {
	await until(() => server.runs.reply(child.id, { id: `${child.id}:1`, permission: { optionId: 'allow_once' } }) ? true : undefined, 'the child\'s permission request');
}

function callOf(server: RunningServer, runId: string, name: string, args: Record<string, unknown>): Promise<{ content: ReadonlyArray<{ type: string; text?: string }>; isError?: boolean }> {
	return server.runs.subagents.call(runId, name, args, NEVER);
}

describe('background children and the rest of the family', () => {
	it('a background task returns an id at once and the child runs on', async () => {
		const { server, runId } = await open();

		const result = await callOf(server, runId, 'task', { name: 'worker', description: 'Works', prompt: HOLD, mode: 'background' });

		const child = server.runs.subagents.childrenOf(runId)[0];
		expect(textOf(result)).toBe(`Agent started in background with agent_id: ${child.id}.`);
		expect(child.status).toBe('running');
		await release(server, child);
		await until(() => child.status === 'idle' ? true : undefined, 'the child to finish');
	});

	it('the turn stays open until a background child finishes, and the parent is told', async () => {
		const { server, runId } = await open(named());

		const turn = streamOf(server.runs, runId, calling('task', { name: 'worker', description: 'Works', prompt: HOLD, mode: 'background' }));
		const request = await until(() => childRequest(turn.events), 'the child\'s permission request');
		await until(() => messageOf(turn.events) === 'done' ? true : undefined, 'the parent\'s prompt to end');
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(turn.events.some(event => event.type === 'end')).toBe(false);
		const started = turn.events.find(event => event.type === 'update' && event.update.status === 'completed');
		expect(JSON.stringify(started)).toContain(`Agent started in background with agent_id: ${request.agentId}.`);

		server.runs.reply(request.agentId, { id: request.id, permission: { optionId: 'allow_once' } });
		await turn.done;

		const entries = server.runs.read(runId)!.entries;
		const prompts = entries.filter(entry => entry.type === 'prompt');
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toMatchObject({ turn: 1, prompt: [{ type: 'text', text: `Agent "worker" (agent_id: ${request.agentId}) has finished. Use read_agent to read its result.` }] });
		expect(entries.indexOf(prompts[1])).toBeLessThan(entries.findIndex(entry => entry.type === 'end'));
		expect(messageOf(turn.events)).toBe('donehello');
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('read_agent waits for a running child and returns its reply', async () => {
		const { server, runId } = await open();
		const child = await background(server, runId, 'worker');

		let settled = false;
		const read = callOf(server, runId, 'read_agent', { agent_id: child.id, wait: true, timeout: 10 }).then(result => { settled = true; return result; });
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(settled).toBe(false);
		await release(server, child);
		const result = await read;

		expect(textOf(result)).toContain(`agent_id: ${child.id}`);
		expect(textOf(result)).toContain('name: worker');
		expect(textOf(result)).toContain('status: idle');
		expect(textOf(result)).toContain('model: mock/mock-1');
		expect(textOf(result)).toMatch(/elapsed: \d+s/);
		expect(textOf(result)).toContain('allow_once');
	});

	it('read_agent without wait reports a running child, and reads only the turns since since_turn', async () => {
		const { server, runId } = await open();
		const child = await background(server, runId, 'worker', 'turn');
		await callOf(server, runId, 'read_agent', { agent_id: child.id, wait: true });
		await callOf(server, runId, 'write_agent', { agent_id: child.id, message: 'turn' });
		await callOf(server, runId, 'read_agent', { agent_id: child.id, wait: true });

		const later = textOf(await callOf(server, runId, 'read_agent', { agent_id: child.id, since_turn: 1 }));

		expect(later).toContain('turn:2');
		expect(later).not.toContain('turn:1');
		expect((await callOf(server, runId, 'read_agent', { agent_id: 'nobody' })).isError).toBe(true);
	});

	it('write_agent gives an idle child its next turn, with its context kept', async () => {
		const { server, runId } = await open();
		const child = await background(server, runId, 'worker', 'turn');
		await callOf(server, runId, 'read_agent', { agent_id: child.id, wait: true });

		const written = await callOf(server, runId, 'write_agent', { agent_id: child.id, message: 'turn' });
		const read = textOf(await callOf(server, runId, 'read_agent', { agent_id: child.id, wait: true }));

		expect(textOf(written)).toBe(`Message delivered to agent ${child.id}.`);
		expect(read).toContain('turn:1');
		expect(read).toContain('turn:2');
		expect(child.turns).toHaveLength(2);
	});

	it('write_agent to a running child is refused', async () => {
		const { server, runId } = await open();
		const child = await background(server, runId, 'worker');

		const written = await callOf(server, runId, 'write_agent', { agent_id: child.id, message: 'hello' });

		expect(written.isError).toBe(true);
		expect(textOf(written)).toContain('running');
		await release(server, child);
	});

	it('list_agents names every child', async () => {
		const { server, runId } = await open();
		await callOf(server, runId, 'task', { name: 'first', description: 'Works', prompt: 'hello' });
		const second = await background(server, runId, 'second');

		const listed = textOf(await callOf(server, runId, 'list_agents', {}));

		const lines = listed.split('\n');
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain('first');
		expect(lines[0]).toContain('idle');
		expect(lines[1]).toContain(second.id);
		expect(lines[1]).toContain('second');
		expect(lines[1]).toContain('running');
		expect(lines[1]).toContain('mock/mock-1');
		await release(server, second);
	});

	it('stop_agent cancels a running child', async () => {
		const { server, runId } = await open();
		const child = await background(server, runId, 'worker');
		await until(() => server.runs.read(child.id)?.entries.some(entry => entry.type === 'request') ? true : undefined, 'the child to ask');

		const stopped = await callOf(server, runId, 'stop_agent', { agent_id: child.id });

		expect(stopped.isError).toBeFalsy();
		expect(child.status).toBe('cancelled');
		expect(textOf(await callOf(server, runId, 'list_agents', {}))).toContain('cancelled');
	});

	it('stopping the parent\'s turn stops its children', async () => {
		const { server, runId } = await open(named());
		const turn = streamOf(server.runs, runId, calling('task', { name: 'worker', description: 'Works', prompt: HOLD, mode: 'background' }));
		await until(() => childRequest(turn.events), 'the child\'s permission request');
		await until(() => messageOf(turn.events) === 'done' ? true : undefined, 'the parent\'s prompt to end');

		server.runs.cancel(runId);
		await turn.done;

		const [child] = server.runs.subagents.childrenOf(runId);
		expect(child.status).toBe('cancelled');
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
	});
});
describe('limits, other agents and closing', () => {
	it('a fourth task waits until one of three running children finishes', async () => {
		const { server, runId } = await open();
		const children = [await background(server, runId, 'one'), await background(server, runId, 'two'), await background(server, runId, 'three')];
		const fourth = await background(server, runId, 'four');
		await until(() => children.every(child => server.runs.read(child.id)?.entries.some(entry => entry.type === 'request')) ? true : undefined, 'three children to ask');
		await new Promise(resolve => setTimeout(resolve, 100));

		expect(server.runs.read(fourth.id)?.entries.some(entry => entry.type === 'request')).toBe(false);
		expect(fourth.status).toBe('running');

		await release(server, children[0]);
		await until(() => server.runs.read(fourth.id)?.entries.some(entry => entry.type === 'request') ? true : undefined, 'the fourth child to start');
		await release(server, fourth);
		await Promise.all(children.slice(1).map(child => release(server, child)));
		await until(() => [...children, fourth].every(child => child.status === 'idle') ? true : undefined, 'every child to finish');
	});

	it('a child names another agent\'s model and opens on that agent with the parent\'s preset name', async () => {
		const seen: Array<{ agent: string; groups: readonly string[] | undefined }> = [];
		const grouped = (id: string, groups: string[]): AgentAdapter => ({
			...mockAdapter({ id }),
			toolGroups: groups.map(group => ({ id: group, label: group, category: 'read' as const })),
			sessionParams: input => { seen.push({ agent: id, groups: input.builtInTools }); return {}; },
		});
		const server = await start([{ adapter: grouped('mock', ['read-a']) }, { adapter: grouped('other', ['read-b']) }]);
		const parent = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'agent-tools', clientTools: [] });

		const result = await callOf(server, parent.runId, 'task', { name: 'worker', description: 'Works', prompt: 'hello', model: 'other/mock-2' });

		expect(textOf(result)).toBe('hello');
		const [child] = server.runs.subagents.childrenOf(parent.runId);
		expect(child.model).toBe('other/mock-2');
		expect(server.runs.read(child.id)).toMatchObject({ agent: 'other', model: 'other/mock-2', preset: 'agent-tools' });
		expect(seen).toEqual([{ agent: 'mock', groups: undefined }, { agent: 'other', groups: undefined }]);
	});

	it('a child on an agent with no tool groups opens with the parent\'s preset name, and so may a run of its own', async () => {
		const seen: Array<{ agent: string; groups: readonly string[] | undefined }> = [];
		const parentAdapter: AgentAdapter = {
			...mockAdapter({ id: 'mock' }),
			toolGroups: [{ id: 'read-a', label: 'read-a', category: 'read' }],
			sessionParams: input => { seen.push({ agent: 'mock', groups: input.builtInTools }); return {}; },
		};
		const plain: AgentAdapter = { ...mockAdapter({ id: 'plain' }), sessionParams: input => { seen.push({ agent: 'plain', groups: input.builtInTools }); return {}; } };
		const server = await start([{ adapter: parentAdapter }, { adapter: plain }]);
		const parent = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'agent-tools', clientTools: [] });

		const result = await callOf(server, parent.runId, 'task', { name: 'worker', description: 'Works', prompt: 'hello', model: 'plain/mock-1' });

		expect(result.isError).toBeFalsy();
		expect(textOf(result)).toBe('hello');
		const [child] = server.runs.subagents.childrenOf(parent.runId);
		expect(server.runs.read(child.id)).toMatchObject({ agent: 'plain', preset: 'agent-tools' });
		expect(seen).toEqual([{ agent: 'mock', groups: undefined }, { agent: 'plain', groups: undefined }]);
	});
	it('an unknown model is a tool error', async () => {
		const { server, runId } = await open();

		const unknownAgent = await callOf(server, runId, 'task', { name: 'w', description: 'd', prompt: 'hello', model: 'nobody/mock-1' });
		const unknownModel = await callOf(server, runId, 'task', { name: 'w', description: 'd', prompt: 'hello', model: 'mock/no-such-model' });

		expect(unknownAgent.isError).toBe(true);
		expect(unknownModel.isError).toBe(true);
		expect(textOf(unknownModel)).toContain('no-such-model');
		expect(server.runs.subagents.childrenOf(runId)).toHaveLength(0);
	});

	it('closing the parent closes its children', async () => {
		const { server, runId } = await open();
		await callOf(server, runId, 'task', { name: 'done', description: 'd', prompt: 'hello' });
		const running = await background(server, runId, 'running');
		await until(() => server.runs.read(running.id)?.entries.some(entry => entry.type === 'request') ? true : undefined, 'the child to ask');

		await server.runs.close(runId);

		const [idle] = server.runs.subagents.childrenOf(runId);
		expect(idle.status).toBe('completed');
		expect(running.status).toBe('cancelled');
		for (const child of [idle, running]) {
			expect(() => server.runs.prompt(child.id, { prompt: text('hi') }, () => undefined, NEVER)).toThrow(expect.objectContaining({ code: 'run_closed' }));
		}
	});

	it('the idle sweep closes a parent\'s children with it, and not before it', async () => {
		let clock = 1_000;
		const server = await start([{ adapter: mockAdapter() }], { runClock: { now: () => clock, idleMs: 50 } });
		const parent = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] });
		await callOf(server, parent.runId, 'task', { name: 'worker', description: 'd', prompt: 'hello' });
		const [child] = server.runs.subagents.childrenOf(parent.runId);

		// The child goes idle first; the parent keeps working, so only the child is past the limit.
		clock += 40;
		await turnOf(server.runs, parent.runId, 'hello');
		clock += 30;
		await server.runs.sweep();

		expect(await turnOf(server.runs, child.id, 'hello').then(messageOf)).toBe('hello');

		clock += 100;
		await server.runs.sweep();

		expect(() => server.runs.prompt(parent.runId, { prompt: text('hi') }, () => undefined, NEVER)).toThrow(expect.objectContaining({ code: 'run_closed' }));
		expect(() => server.runs.prompt(child.id, { prompt: text('hi') }, () => undefined, NEVER)).toThrow(expect.objectContaining({ code: 'run_closed' }));
	});
	it('a child\'s edits are reported like the parent\'s', async () => {
		const { server, runId } = await open(named());
		const file = path.join(server.root, 'child-edited.txt');
		fs.writeFileSync(file, 'a\nb\nc\n');
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit', kind: 'edit', status: 'pending', content: [{ type: 'diff', path: file, oldText: 'b', newText: 'B' }] },
			{ write: { path: file, text: 'a\nB\nc\n' } },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' },
		];

		const turn = streamOf(server.runs, runId, calling('task', { name: 'editor', description: 'Edits', prompt: `emit:${JSON.stringify(steps)}` }));
		await turn.done;

		const edit = childEvents(turn.events).find(event => event.event.type === 'edit');
		expect(edit?.event).toEqual({ type: 'edit', edit: { toolCallId: 'e1', path: file, before: 'a\nb\nc\n', after: 'a\nB\nc\n' } });
	});
});
describe('notices of stopped children', () => {
	it('a child stopped by stop_agent sends no notice', async () => {
		const { server, runId } = await open();
		const child = await background(server, runId, 'worker');
		await until(() => server.runs.read(child.id)?.entries.some(entry => entry.type === 'request') ? true : undefined, 'the child to ask');

		await callOf(server, runId, 'stop_agent', { agent_id: child.id });

		expect(child.status).toBe('cancelled');
		expect(await server.runs.subagents.nextNotice(runId, new AbortController().signal)).toBeUndefined();
	});

	it('a child stopped by a cancelled turn sends no notice in the next turn', async () => {
		const { server, runId } = await open(named());
		const first = streamOf(server.runs, runId, calling('task', { name: 'worker', description: 'Works', prompt: HOLD, mode: 'background' }));
		await until(() => childRequest(first.events), 'the child\'s permission request');
		await until(() => messageOf(first.events) === 'done' ? true : undefined, 'the parent\'s prompt to end');
		server.runs.cancel(runId);
		await first.done;

		const second = streamOf(server.runs, runId, 'hello');
		await second.done;

		expect(messageOf(second.events)).toBe('hello');
		const prompts = server.runs.read(runId)!.entries.filter(entry => entry.type === 'prompt');
		expect(JSON.stringify(prompts)).not.toContain('has finished');
	});
});