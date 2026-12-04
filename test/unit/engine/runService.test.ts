/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../../src/adapters/claude';
import type { AgentAdapter } from '../../../src/core/adapter';
import { permissionDetailOf, permissionKindOf } from '../../../src/engine/agentRuns/permissionKind';
import type { AgentApi } from '../../../src/engine/agentRuns/agentApi';
import type { PermissionAnswer, PermissionAsk, PromptHandlers } from '../../../src/engine/acp/agentClient';
import type { AcpConfigOption } from '../../../src/engine/acp/protocol';
import { MAX_NUDGES, NUDGE_NOTICE, NUDGE_TEXT, TASK_COMPLETE } from '../../../src/engine/agentRuns/autopilot';
import type { HubToolGroup } from '../../../src/engine/agentRuns/hubToolGroups';
import { RunError, RunService, type RunServiceDeps } from '../../../src/engine/agentRuns/RunService';
import { MAX_SUBAGENT_DEPTH } from '../../../src/engine/agentRuns/SubagentService';
import { usageToolGroup } from '../../../src/engine/agentRuns/usageToolGroup';
import type { ToolDef } from '../../../src/engine/model/chat';
import type { RunLogStore } from '../../../src/engine/agentRuns/runLog';
import type { ApprovalLevel, TurnPolicy } from '../../../src/engine/agentRuns/turnPolicy';
import type { RunClientToolWire, RunContentBlockWire, RunEventWire, RunReplyWire, RunRequestWire } from '../../../src/hosts/http/wire';
import { closeServers, mockAdapter, start, type RunningServer } from './serverHarness';

afterEach(closeServers);

const TOOL: RunClientToolWire = { name: 'do_a_thing', description: 'Does a thing', inputSchema: { type: 'object', properties: { answer: { type: 'number' } } }, category: 'other' };

function text(value: string): RunContentBlockWire[] {
	return [{ type: 'text', text: value }];
}

/** A turn of a run, as a client sees it: the events so far, and the promise of the turn's end. */
interface Turn {
	readonly events: RunEventWire[];
	readonly done: Promise<void>;
	readonly abort: AbortController;
}

function turnOf(runs: RunService, runId: string, prompt: string): Turn {
	const events: RunEventWire[] = [];
	const abort = new AbortController();
	return { events, abort, done: runs.prompt(runId, { prompt: text(prompt) }, event => events.push(event), abort.signal) };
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

function requestOf(turn: Turn, kind: RunRequestWire['kind']): Promise<RunRequestWire> {
	return until(() => {
		const event = turn.events.find(candidate => candidate.type === 'request' && candidate.request.kind === kind);
		return event?.type === 'request' ? event.request : undefined;
	}, `a ${kind} request`);
}

function messageOf(events: readonly RunEventWire[]): string {
	return events.flatMap(event => {
		const update = event.type === 'update' ? event.update as { sessionUpdate?: string; content?: { text?: string } } : undefined;
		return update?.sessionUpdate === 'agent_message_chunk' && update.content?.text ? [update.content.text] : [];
	}).join('');
}

async function open(adapter: AgentAdapter = mockAdapter(), preset = 'client-tools', clientTools: RunClientToolWire[] = []): Promise<{ server: RunningServer; runId: string }> {
	const server = await start([{ adapter }]);
	const created = await server.runs.create({ model: `${adapter.id}/mock-1`, cwd: server.root, preset, clientTools });
	return { server, runId: created.runId };
}

describe('RunService', () => {
	it('streams the agent\'s text and ends the turn', async () => {
		const { server, runId } = await open();

		const turn = turnOf(server.runs, runId, 'hello');
		await turn.done;

		expect(messageOf(turn.events)).toBe('hello');
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('does not check the preset of the input', async () => {
		const server = await start([{ adapter: mockAdapter() }]);

		const created = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'nope', clientTools: [] });

		expect(created.runId).toBeTruthy();
	});

	it('refuses an agent that is turned off, with a clear message', async () => {
		const server = await start([{ adapter: mockAdapter(), enabled: false }]);

		const failure = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] }).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(RunError);
		expect((failure as RunError).status).toBe(404);
		expect((failure as RunError).message).toContain('turned off or has no account');
		expect(server.holds.taken).toBe(0);
	});

	it('names the agent of a model, and none for a model no agent has', async () => {
		const server = await start([{ adapter: mockAdapter() }, { adapter: mockAdapter({ id: 'other' }) }]);

		expect(server.runs.agentKeyOf('other/mock-1')).toBe('other');
		expect(server.runs.agentKeyOf('nobody/mock-1')).toBeUndefined();
		expect(server.runs.handoffOptions()).toEqual({ detail: 'full', maxCharacters: 40000, maxToolResultCharacters: 4000 });
	});

	it('holds the agent process once while a run is open and lets go once when it closes', async () => {
		const { server, runId } = await open();

		expect(server.holds).toEqual({ taken: 1, released: 0 });
		await server.runs.close(runId);
		await server.runs.close(runId);

		expect(server.holds).toEqual({ taken: 1, released: 1 });
	});

	it('lets go of the agent process when the run fails to open', async () => {
		const server = await start([{ adapter: mockAdapter(), launch: () => Promise.resolve(undefined) }]);

		await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] }).catch(() => undefined);

		expect(server.holds).toEqual({ taken: 1, released: 1 });
	});

	it('refuses a model no agent has', async () => {
		const server = await start([{ adapter: mockAdapter() }]);

		const failure = await server.runs.create({ model: 'nobody/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] }).catch((error: unknown) => error);

		expect((failure as RunError).status).toBe(404);
	});

	it('passes a tool call and its completion on in order', async () => {
		const { server, runId } = await open();

		const turn = turnOf(server.runs, runId, 'toolcard');
		await turn.done;

		const kinds = turn.events.flatMap(event => event.type === 'update' ? [String(event.update.sessionUpdate)] : []).filter(kind => kind.startsWith('tool_call'));
		expect(kinds).toEqual(['tool_call', 'tool_call_update']);
	});

	it('asks the client for a permission and gives the agent the answer, once', async () => {
		const { server, runId } = await open();

		const turn = turnOf(server.runs, runId, 'permission');
		const request = await requestOf(turn, 'permission');
		if (request.kind !== 'permission') {
			throw new Error('Expected a permission request.');
		}
		expect(request).toMatchObject({ title: 'Write a.txt', permissionKind: 'edit', toolCallId: 'call-1' });
		expect(request.id.startsWith(`${runId}:`)).toBe(true);
		const reply: RunReplyWire = { id: request.id, permission: { optionId: request.options[1].optionId } };

		expect(server.runs.reply(runId, reply)).toBe(true);
		await turn.done;

		expect(messageOf(turn.events)).toContain('reject_once');
		expect(server.runs.reply(runId, reply)).toBe(false);
	});

	it('runs a client tool through the client and gives the agent its result', async () => {
		const { server, runId } = await open(mockAdapter(), 'client-tools', [TOOL]);

		const turn = turnOf(server.runs, runId, 'tool');
		const request = await requestOf(turn, 'client_tool_call');
		expect(request).toMatchObject({ kind: 'client_tool_call', name: 'do_a_thing', input: { answer: 42 } });

		expect(server.runs.reply(runId, { id: request.id, toolResult: { content: [{ type: 'text', text: 'X1' }] } })).toBe(true);
		await turn.done;

		expect(messageOf(turn.events)).toContain('X1');
	});

	it('does not take a permission answer for a tool request', async () => {
		const { server, runId } = await open(mockAdapter(), 'client-tools', [TOOL]);
		const turn = turnOf(server.runs, runId, 'tool');
		const request = await requestOf(turn, 'client_tool_call');

		expect(server.runs.reply(runId, { id: request.id, permission: { optionId: 'allow_once' } })).toBe(false);

		server.runs.reply(runId, { id: request.id, toolResult: { content: [{ type: 'text', text: 'ok' }] } });
		await turn.done;
	});

	it('cancels a running turn, which ends with a stop reason of cancelled', async () => {
		const { server, runId } = await open(mockAdapter({ env: { MOCK_ACP_MODE: 'slow' } }));

		const turn = turnOf(server.runs, runId, 'go');
		await until(() => messageOf(turn.events) === 'working' ? true : undefined, 'the agent to start');

		expect(server.runs.cancel(runId)).toBe(true);
		await turn.done;

		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
		expect(server.runs.cancel('00000000-0000-4000-8000-000000000000')).toBe(false);
	});

	it('whenAgentIdle waits for the agent\'s running turn', async () => {
		const { server, runId } = await open(mockAdapter({ env: { MOCK_ACP_MODE: 'slow' } }));
		const turn = turnOf(server.runs, runId, 'go');
		await until(() => messageOf(turn.events) === 'working' ? true : undefined, 'the agent to start');

		let idle = false;
		const waiting = server.runs.whenAgentIdle('mock').then(() => { idle = true; });
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(idle).toBe(false);

		server.runs.cancel(runId);
		await turn.done;
		await waiting;
		expect(idle).toBe(true);
	});

	it('whenAgentIdle resolves when the turn ends in an error', async () => {
		const { server, runId } = await open(mockAdapter({ env: { MOCK_ACP_MODE: 'crash-mid-request' } }));
		const turn = turnOf(server.runs, runId, 'go');
		const waiting = server.runs.whenAgentIdle('mock');

		await turn.done;
		await waiting;

		expect(turn.events.some(event => event.type === 'error')).toBe(true);
		expect(server.runs.isAgentBusy('mock')).toBe(false);
	});

	it('dispose releases whoever waits for the agent to be idle', async () => {
		const { server, runId } = await open(mockAdapter({ env: { MOCK_ACP_MODE: 'slow' } }));
		const turn = turnOf(server.runs, runId, 'go');
		await until(() => messageOf(turn.events) === 'working' ? true : undefined, 'the agent to start');
		const waiting = server.runs.whenAgentIdle('mock');

		server.runs.dispose();

		await expect(waiting).resolves.toBeUndefined();
		await turn.done.catch(() => undefined);
	});

	it('whenAgentIdle resolves at once when no turn runs', async () => {
		const { server } = await open();

		await expect(server.runs.whenAgentIdle('mock')).resolves.toBeUndefined();
		await expect(server.runs.whenAgentIdle('nobody')).resolves.toBeUndefined();
	});

	it('settles a pending permission when the client goes away, and takes the next prompt', async () => {
		const { server, runId } = await open();

		const turn = turnOf(server.runs, runId, 'permission');
		await requestOf(turn, 'permission');
		turn.abort.abort();
		await turn.done;

		expect(messageOf(turn.events)).toContain('"outcome":"cancelled"');
		expect(messageOf(turn.events)).not.toContain('allow_once');
		const next = turnOf(server.runs, runId, 'hello');
		await next.done;
		expect(messageOf(next.events)).toBe('hello');
	});

	it('answers a permission that arrives after the client went away as cancelled, and takes the next prompt', async () => {
		const { server, runId } = await open();

		const turn = turnOf(server.runs, runId, 'late-permission');
		await new Promise(resolve => setTimeout(resolve, 50));
		turn.abort.abort();
		await turn.done;

		expect(messageOf(turn.events)).toContain('"outcome":"cancelled"');
		const next = turnOf(server.runs, runId, 'hello');
		await next.done;
		expect(messageOf(next.events)).toBe('hello');
	});

	it('answers a client tool call that arrives after the client went away with an error, and takes the next prompt', async () => {
		const { server, runId } = await open(mockAdapter(), 'client-tools', [TOOL]);

		const turn = turnOf(server.runs, runId, 'late-tool');
		await new Promise(resolve => setTimeout(resolve, 50));
		turn.abort.abort();
		await turn.done;

		expect(messageOf(turn.events)).toContain('tool:error:The client went away.');
		const next = turnOf(server.runs, runId, 'hello');
		await next.done;
		expect(messageOf(next.events)).toBe('hello');
	});

	it('refuses a second prompt while a turn runs, and lets the first go on', async () => {
		const { server, runId } = await open(mockAdapter({ env: { MOCK_ACP_MODE: 'slow' } }));
		const first = turnOf(server.runs, runId, 'go');
		await until(() => messageOf(first.events) === 'working' ? true : undefined, 'the agent to start');

		expect(() => server.runs.prompt(runId, { prompt: text('again') }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ status: 409 }));
		// The refused prompt must not have touched the running turn.
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(first.events.some(event => event.type === 'end' || event.type === 'error')).toBe(false);
		server.runs.cancel(runId);
		await first.done;

		expect(first.events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
	});

	it('refuses a prompt with run_closed when the agent restarted between turns', async () => {
		const { server, runId } = await open();
		await turnOf(server.runs, runId, 'hello').done;

		await server.services.get('mock')!.restart();

		expect(() => server.runs.prompt(runId, { prompt: text('hello') }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ status: 409, code: 'run_closed', message: 'This run is closed; continue in a new run.' }));
		expect(() => server.runs.prompt(runId, { prompt: text('hello') }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ code: 'run_closed' }));
	});

	it('closes a run, which then refuses prompts with run_closed and keeps its log', async () => {
		const { server, runId } = await open();
		await turnOf(server.runs, runId, 'hello').done;

		expect(await server.runs.close(runId)).toBe(true);

		expect(() => server.runs.prompt(runId, { prompt: text('hello') }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ status: 409, code: 'run_closed' }));
		expect(server.runs.read(runId)?.entries.length).toBeGreaterThan(0);
		expect(await server.runs.close(runId)).toBe(false);
	});

	it('a prompt\'s requestId is kept in the log', async () => {
		const { server, runId } = await open();
		await server.runs.prompt(runId, { prompt: text('hello'), requestId: 'req-1' }, () => undefined, new AbortController().signal);
		await server.runs.prompt(runId, { prompt: text('again') }, () => undefined, new AbortController().signal);

		const prompts = server.runs.read(runId)!.entries.filter(entry => entry.type === 'prompt');

		expect(prompts[0]).toMatchObject({ requestId: 'req-1' });
		expect(prompts[1]).not.toHaveProperty('requestId');
	});

	it('answers false when it closes a run it does not know', async () => {
		const server = await start([{ adapter: mockAdapter() }]);

		expect(await server.runs.close('00000000-0000-4000-8000-000000000000')).toBe(false);
	});

	it('closes a running turn as a cancel does', async () => {
		const { server, runId } = await open(mockAdapter({ env: { MOCK_ACP_MODE: 'slow' } }));
		const turn = turnOf(server.runs, runId, 'go');
		await until(() => messageOf(turn.events) === 'working' ? true : undefined, 'the agent to start');

		expect(await server.runs.close(runId)).toBe(true);
		await turn.done;

		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
	});

	it('closes a run idle for the limit, and not one with a turn in progress', async () => {
		let clock = 1_000;
		const server = await start([{ adapter: mockAdapter({ env: { MOCK_ACP_MODE: 'slow' } }) }], { runClock: { now: () => clock, idleMs: 50 } });
		const idle = (await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] })).runId;
		const busy = (await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] })).runId;
		const turn = turnOf(server.runs, busy, 'go');
		await until(() => messageOf(turn.events) === 'working' ? true : undefined, 'the agent to start');

		clock += 100;
		await server.runs.sweep();

		expect(() => server.runs.prompt(idle, { prompt: text('hello') }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ code: 'run_closed' }));
		expect(turn.events.some(event => event.type === 'end')).toBe(false);
		server.runs.cancel(busy);
		await turn.done;
	});

	it('refuses a prompt for a run it does not know', async () => {
		const server = await start([{ adapter: mockAdapter() }]);

		expect(() => server.runs.prompt('00000000-0000-4000-8000-000000000000', { prompt: text('hi') }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ status: 404 }));
	});

	it('refuses to switch a run to another agent', async () => {
		const server = await start([{ adapter: mockAdapter() }, { adapter: mockAdapter({ id: 'other' }) }]);
		const { runId } = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] });

		expect(() => server.runs.prompt(runId, { prompt: text('hi'), model: 'other/mock-1' }, () => undefined, new AbortController().signal)).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('Switching agents') }));
	});

	it('stores the prompt and every event of each turn, numbered by turn', async () => {
		const { server, runId } = await open();
		await turnOf(server.runs, runId, 'hello').done;
		await turnOf(server.runs, runId, 'hello').done;

		const log = server.runs.read(runId)!;

		expect(log).toMatchObject({ runId, agent: 'mock', model: 'mock/mock-1', preset: 'client-tools' });
		const shape = log.entries.map(entry => `${entry.turn}:${entry.type}`);
		expect(shape[0]).toBe('1:prompt');
		expect(shape.at(-1)).toBe('2:end');
		expect(shape).toContain('1:update');
		expect(shape.indexOf('2:prompt')).toBeGreaterThan(shape.lastIndexOf('1:end'));
	});

	it('still registers a client tool of category other under agent-tools, though the agent has an other group', async () => {
		const grouped: AgentAdapter = { ...mockAdapter(), toolGroups: [{ id: 'todo', label: 'Todo', category: 'other' }, { id: 'read', label: 'Read', category: 'read' }] };
		const server = await start([{ adapter: grouped }]);
		const { runId } = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'agent-tools', clientTools: [TOOL, { ...TOOL, name: 'read_thing', category: 'read' }] });

		const turn = turnOf(server.runs, runId, 'tool');
		const request = await requestOf(turn, 'client_tool_call');
		server.runs.reply(runId, { id: request.id, toolResult: { content: [{ type: 'text', text: 'X1' }] } });
		await turn.done;

		expect(request).toMatchObject({ name: 'do_a_thing' });
		expect(messageOf(turn.events)).toContain('X1');
	});

	it('create leaves the agent\'s built-in tools alone and offers every client tool, an execute one too', async () => {
		const seen: Array<readonly string[] | undefined> = [];
		const grouped: AgentAdapter = {
			...mockAdapter(),
			toolGroups: [{ id: 'read', label: 'Read', category: 'read' }, { id: 'shell', label: 'Shell', category: 'execute' }],
			sessionParams: input => { seen.push(input.builtInTools); return {}; },
		};
		const server = await start([{ adapter: grouped }]);
		const execute: RunClientToolWire = { ...TOOL, name: 'run_it', category: 'execute', liveExecute: true };

		const { runId } = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'agent-tools', clientTools: [TOOL, execute] });
		const turn = turnOf(server.runs, runId, 'tools');
		await turn.done;

		expect(seen).toEqual([undefined]);
		expect(messageOf(turn.events)).toContain('do_a_thing');
		expect(messageOf(turn.events)).toContain('run_it');
	});

	it('update events of a client tool call carry clientTool', async () => {
		const adapter: AgentAdapter = { ...mockAdapter({ id: 'claude' }), toolNameOf: update => typeof update.fakeName === 'string' ? update.fakeName : undefined };
		const terminal: RunClientToolWire = { ...TOOL, name: 'run_in_terminal', category: 'execute', liveExecute: true };
		const { server, runId } = await open(adapter, 'client-tools', [terminal]);
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Terminal', kind: 'execute', status: 'pending', fakeName: 'mcp__hub__run_in_terminal' },
			{ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
			{ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Bash', kind: 'execute', status: 'pending', fakeName: 'Bash' },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		await turn.done;

		const labelled = turn.events.flatMap(event => event.type === 'update' && typeof event.update.toolCallId === 'string' ? [[event.update.toolCallId, event.clientTool]] : []);
		expect(labelled).toEqual([['t1', 'run_in_terminal'], ['t1', 'run_in_terminal'], ['t2', undefined]]);
		expect(turn.events.filter(event => event.type === 'update' && 'clientTool' in event && event.update.toolCallId === 't2')).toEqual([]);
	});

	it('update events of a tool call carry the tool name the agent gave it', async () => {
		const adapter: AgentAdapter = { ...mockAdapter({ id: 'claude' }), toolNameOf: update => typeof update.fakeName === 'string' ? update.fakeName : undefined };
		const { server, runId } = await open(adapter);
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Load skill', kind: 'other', status: 'pending', fakeName: 'Skill' },
			{ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
			{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		await turn.done;

		const named = turn.events.flatMap(event => event.type === 'update' ? [[event.update.sessionUpdate, event.toolName]] : []);
		expect(named.slice(0, 3)).toEqual([['tool_call', 'Skill'], ['tool_call_update', 'Skill'], ['agent_message_chunk', undefined]]);
	});

	it('learns an Agent call\'s subagent from its later updates, which only the first names the tool in', async () => {
		const adapter: AgentAdapter = { ...mockAdapter({ id: 'claude' }), toolNameOf: claudeAdapter.toolNameOf, subagentOf: claudeAdapter.subagentOf };
		const { server, runId } = await open(adapter);
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'think', title: 'Task', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } },
			{ sessionUpdate: 'tool_call_update', toolCallId: 't1', rawInput: { description: 'Greet', prompt: 'Say hi', model: 'haiku', effort: 'high' } },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		await turn.done;

		const subagents = turn.events.flatMap(event => event.type === 'update' && event.update.toolCallId === 't1' ? [event.subagent] : []);
		expect(subagents).toEqual([{}, { name: 'Greet', model: 'haiku', reasoningEffort: 'high' }]);
	});

	it('passes on the task a reported subagent names', async () => {
		const { server, runId } = await open(mockAdapter({ id: 'claude' }));
		const steps = [
			{ sessionUpdate: 'tool_call_update', toolCallId: 'c', subagent: { name: 'Pinger', task: 'Say PONG' } },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		await turn.done;

		const subagents = turn.events.flatMap(event => event.type === 'update' && event.update.toolCallId === 'c' ? [event.subagent] : []);
		expect(subagents).toEqual([{ name: 'Pinger', task: 'Say PONG' }]);
	});

	it('a native child\'s tool calls carry the parent call\'s id, and the Agent call is marked as a subagent', async () => {
		const adapter: AgentAdapter = { ...mockAdapter({ id: 'claude' }), toolNameOf: claudeAdapter.toolNameOf, parentToolCallOf: claudeAdapter.parentToolCallOf, subagentOf: claudeAdapter.subagentOf };
		const { server, runId } = await open(adapter);
		const meta = (extra: Record<string, unknown>): Record<string, unknown> => ({ claudeCode: extra });
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'think', title: 'Task', status: 'pending', rawInput: {}, _meta: meta({ toolName: 'Agent' }) },
			{ sessionUpdate: 'tool_call_update', toolCallId: 't1', rawInput: { description: 'List files', prompt: 'List them', model: 'haiku', run_in_background: false }, _meta: meta({ toolName: 'Agent' }) },
			{ sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'read', title: 'Read', status: 'pending', _meta: meta({ toolName: 'Read', parentToolUseId: 't1' }) },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' },
			{ sessionUpdate: 'tool_call', toolCallId: 'o1', kind: 'read', title: 'Read', status: 'pending', _meta: meta({ toolName: 'Read' }) },
			{ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', _meta: meta({ toolName: 'Agent', toolResponse: { resolvedModel: 'claude-haiku-4-5' } }) },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		await turn.done;

		const labelled = turn.events.flatMap(event => event.type === 'update' && typeof event.update.toolCallId === 'string' ? [[event.update.toolCallId, event.parentToolCallId, event.subagent]] : []);
		expect(labelled).toEqual([
			['t1', undefined, {}],
			['t1', undefined, { name: 'List files', model: 'haiku' }],
			['c1', 't1', undefined],
			['c1', 't1', undefined],
			['o1', undefined, undefined],
			['t1', undefined, { name: 'List files', model: 'claude-haiku-4-5' }],
		]);
	});
	it('a permission for a tool call seen as an edit is an edit permission', async () => {
		const { server, runId } = await open();
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit', kind: 'edit', status: 'pending' },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'e1', content: [{ type: 'diff', path: '/w/notes.txt', oldText: 'a', newText: 'b' }] },
			{ permission: { toolCallId: 'e1', title: 'Edit notes.txt' } },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		const request = await requestOf(turn, 'permission');
		server.runs.reply(runId, { id: request.id, permission: { optionId: 'allow_once' } });
		await turn.done;

		expect(request).toMatchObject({ kind: 'permission', title: 'Edit notes.txt', permissionKind: 'edit', detail: '/w/notes.txt', toolCallId: 'e1' });
	});

	it('a permission keeps the kind it names over the one seen earlier', async () => {
		const { server, runId } = await open();
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit', kind: 'edit', status: 'pending' },
			{ permission: { toolCallId: 'e1', title: 'Run it', kind: 'execute', rawInput: { command: 'ls' } } },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		const request = await requestOf(turn, 'permission');
		server.runs.reply(runId, { id: request.id, permission: { optionId: 'allow_once' } });
		await turn.done;

		expect(request).toMatchObject({ permissionKind: 'execute', detail: 'ls' });
	});

	it('edit events precede the completing update and are stored', async () => {
		const { server, runId } = await open();
		const file = path.join(server.root, 'edited.txt');
		fs.writeFileSync(file, 'a\nb\nc\n');
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit', kind: 'edit', status: 'pending', content: [{ type: 'diff', path: file, oldText: 'b', newText: 'B' }] },
			{ write: { path: file, text: 'a\nB\nc\n' } },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' },
		];

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify(steps)}`);
		await turn.done;

		const shape = turn.events.flatMap(event => event.type === 'edit' ? ['edit'] : event.type === 'update' && event.update.toolCallId === 'e1' ? [String(event.update.status ?? event.update.sessionUpdate)] : []);
		expect(shape).toEqual(['pending', 'edit', 'completed']);
		expect(turn.events.find(event => event.type === 'edit')).toEqual({ type: 'edit', edit: { toolCallId: 'e1', path: file, before: 'a\nb\nc\n', after: 'a\nB\nc\n' } });
		expect(server.runs.read(runId)?.entries.map(entry => entry.type)).toContain('edit');
	});

	it('lists the presets, and the ones each agent offers', async () => {
		const grouped: AgentAdapter = { ...mockAdapter({ id: 'grouped' }), toolGroups: [{ id: 'read', label: 'Read', category: 'read' }] };
		const server = await start([{ adapter: mockAdapter() }, { adapter: grouped }]);

		expect(server.runs.options()).toEqual({
			presets: [{ id: 'agent-tools', name: 'Agent tools' }, { id: 'client-tools', name: 'Client tools' }],
			agents: [
				{ key: 'mock', displayName: 'mock', presets: ['client-tools'] },
				{ key: 'grouped', displayName: 'grouped', presets: ['agent-tools', 'client-tools'] },
			],
		});
	});

	it('lists the saved models', async () => {
		const models = [{ id: 'mock/mock-1', agent: 'mock', name: 'Mock One' }];
		expect((await start([{ adapter: mockAdapter() }], { models })).runs.models()).toEqual(models);
		expect((await start()).runs.models()).toEqual([]);
	});
});

describe('run options', () => {
	it('passes plugin folders to the agent session', async () => {
		const seen: Array<readonly string[] | undefined> = [];
		const adapter: AgentAdapter = { ...mockAdapter(), sessionParams: input => { seen.push(input.plugins); return {}; } };
		const server = await start([{ adapter }]);

		await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] }, { plugins: ['C:/p1'] });

		expect(seen).toEqual([['C:/p1']]);
	});

	it('resumes the agent session it is given', async () => {
		const { server, runId } = await open();
		const sessionId = server.runs.sessionIdOf(runId)!;
		await turnOf(server.runs, runId, 'turn').done;
		await server.runs.close(runId);

		const resumed = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] }, { resume: { sessionId } });
		const turn = turnOf(server.runs, resumed.runId, 'turn');
		await turn.done;

		expect(server.runs.sessionIdOf(resumed.runId)).toBe(sessionId);
		expect(messageOf(turn.events)).toBe('turn:2');
	});

	it('opens a fresh session and says so when resuming fails', async () => {
		const server = await start([{ adapter: mockAdapter({ env: { MOCK_ACP_MODE: 'no-resume' } }) }]);
		let fresh = 0;

		const created = await server.runs.create({ model: 'mock/mock-1', cwd: server.root, preset: 'client-tools', clientTools: [] }, { resume: { sessionId: 'gone', onFresh: () => { fresh++; } } });
		const turn = turnOf(server.runs, created.runId, 'turn');
		await turn.done;

		expect(fresh).toBe(1);
		expect(messageOf(turn.events)).toBe('turn:1');
	});

	it('names the tool call of a client tool request', async () => {
		const readThing: RunClientToolWire = { ...TOOL, name: 'read_thing', category: 'read' };
		const { server, runId } = await open(mockAdapter({ id: 'claude' }), 'client-tools', [readThing]);

		const turn = turnOf(server.runs, runId, `emit:${JSON.stringify([{ call: { name: 'read_thing', arguments: {} } }])}`);
		const request = await requestOf(turn, 'client_tool_call');
		server.runs.reply(runId, { id: request.id, toolResult: { content: [{ type: 'text', text: 'ok' }] } });
		await turn.done;

		const call = turn.events.find(event => event.type === 'update' && event.update.sessionUpdate === 'tool_call');
		expect(call?.type === 'update' ? call.update.toolCallId : undefined).toBeDefined();
		expect(request).toMatchObject({ kind: 'client_tool_call', toolCallId: call?.type === 'update' ? call.update.toolCallId : undefined });
	});
});

describe('permission requests', () => {
	it('classify the tool call', () => {
		expect(permissionKindOf({ kind: 'delete' })).toBe('edit');
		expect(permissionKindOf({ kind: 'move' })).toBe('edit');
		expect(permissionKindOf({ kind: 'execute' })).toBe('execute');
		expect(permissionKindOf({ kind: 'fetch' })).toBe('fetch');
		expect(permissionKindOf({ kind: 'think' })).toBe('other');
		expect(permissionKindOf(undefined)).toBe('other');
	});

	it('name the files, or else the command', () => {
		expect(permissionDetailOf({ locations: [{ path: 'a' }, { path: 'b' }] })).toBe('a, b');
		expect(permissionDetailOf({ rawInput: { command: 'ls' } })).toBe('ls');
		expect(permissionDetailOf({ locations: [], rawInput: { command: 7 } })).toBeUndefined();
		expect(permissionDetailOf(undefined)).toBeUndefined();
	});
});

/** An agent that records what the run service sets on its session and how it answers its permission requests. */
class ScriptedAgent {
	readonly sets: Array<[string, string]> = [];
	readonly answers: PermissionAnswer[] = [];
	/** Every prompt sent, with the session it went to. */
	readonly prompted: Array<{ session: string; text: string }> = [];
	/** What the run log stored. */
	readonly logged: Array<Record<string, unknown>> = [];
	/** The tools each run registered on the bridge, with the executor the agent calls them through, in order of creation. */
	readonly bridges: Array<{ tools: ToolDef[]; call: (name: string, input: unknown, signal: AbortSignal) => Promise<unknown> }> = [];
	script: (sessionId: string, handlers: PromptHandlers) => Promise<void> = () => Promise.resolve();
	/** Whether a prompt that ends after a cancel reports `cancelled`; an agent that does not reports `end_turn`. */
	reportsCancel = true;
	private opened = 0;

	constructor(private readonly offered: readonly AcpConfigOption[]) { }

	readonly api = {
		createSession: () => Promise.resolve({ sessionId: `s${++this.opened}`, configOptions: this.offered }),
		closeSession: () => Promise.resolve(),
		onDidChange: () => ({ dispose: () => undefined }),
		setConfigOption: (_session: string, id: string, value: string) => {
			this.sets.push([id, value]);
			return Promise.resolve(undefined);
		},
		prompt: async (sessionId: string, blocks: Array<{ text?: string }>, handlers: PromptHandlers) => {
			this.prompted.push({ session: sessionId, text: blocks.map(block => block.text ?? '').join('') });
			await this.script(sessionId, handlers);
			return { stopReason: this.reportsCancel && handlers.token?.isCancellationRequested ? 'cancelled' : 'end_turn' };
		},
	} as unknown as AgentApi;

	async ask(handlers: PromptHandlers, kinds: string[], toolCallId = 'c'): Promise<void> {
		const ask: PermissionAsk = { sessionId: 's', toolCall: { toolCallId }, options: kinds.map(kind => ({ optionId: kind, name: kind, kind })) };
		this.answers.push(await (handlers.onPermission as (ask: PermissionAsk) => Promise<PermissionAnswer>)(ask));
	}
}

const MODE_OPTION: AcpConfigOption = {
	id: 'mode', name: 'Mode', type: 'select', currentValue: 'default',
	options: ['default', 'bypassPermissions', 'workspace-write', 'agent-full-access'].map(value => ({ value, name: value })),
};

function policyOf(level: ApprovalLevel): TurnPolicy & { level: ApprovalLevel } {
	const policy = { level, approval: () => policy.level, mode: () => 'interactive' as const };
	return policy;
}

/** A run service over a scripted agent that the registry knows as `key`. */
function scripted(key: string, offered: readonly AcpConfigOption[] = [MODE_OPTION], extra: Partial<RunServiceDeps> = {}): { runs: RunService; agent: ScriptedAgent } {
	const agent = new ScriptedAgent(offered);
	const target = { agent: { adapter: mockAdapter({ id: key }), enabled: true, settings: undefined, client: () => Promise.resolve(agent.api), retain: () => () => undefined }, agentModel: 'm', key };
	const runs = new RunService({
		resolve: () => target,
		bridge: {
			registerSession: (tools: ToolDef[], call: (name: string, input: unknown, signal: AbortSignal) => Promise<unknown>) => {
				agent.bridges.push({ tools, call });
				return Promise.resolve({ url: 'http://127.0.0.1:1', token: 't' });
			},
			updateTools: () => undefined, unregisterSession: () => undefined,
		} as unknown as RunServiceDeps['bridge'],
		store: { start: () => undefined, append: (_id: string, entry: Record<string, unknown>) => { agent.logged.push(entry); }, read: () => undefined } as unknown as RunLogStore,
		log: () => undefined,
		allTargets: () => [],
		...extra,
	});
	cleanupRuns.push(runs);
	return { runs, agent };
}

const cleanupRuns: RunService[] = [];
afterEach(() => { for (const runs of cleanupRuns.splice(0)) { runs.dispose(); } });

const create = (runs: RunService, options?: { parentId: string; depth: number }): Promise<{ runId: string }> =>
	runs.create({ model: 'm', cwd: '.', preset: '', clientTools: [] }, options);

function turnWith(runs: RunService, runId: string, policy?: TurnPolicy): Turn {
	const events: RunEventWire[] = [];
	const abort = new AbortController();
	return { events, abort, done: runs.begin(runId, { prompt: text('go') }, event => events.push(event), abort.signal, policy)() };
}

describe('turn policy', () => {
	it('applies a turn\'s reasoning effort before its prompt', async () => {
		const effort: AcpConfigOption = { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: ['low', 'medium', 'high'].map(value => ({ value, name: value })) };
		const { runs, agent } = scripted('claude', [effort]);
		const { runId } = await create(runs);
		const observed: Array<[string, string]> = [];
		agent.script = async () => { observed.push(...agent.sets); };
		await runs.prompt(runId, { prompt: text('go'), reasoningEffort: 'high' }, () => undefined, new AbortController().signal);
		expect(observed).toContainEqual(['effort', 'high']);
	});
	it('sets the registry\'s Allow all mode once, and the Manual one when the level changes back', async () => {
		const { runs, agent } = scripted('claude');
		const { runId } = await create(runs);
		const policy = policyOf('allowAll');

		await turnWith(runs, runId, policy).done;
		await turnWith(runs, runId, policy).done;
		expect(agent.sets).toEqual([['mode', 'bypassPermissions']]);

		policy.level = 'manual';
		await turnWith(runs, runId, policy).done;
		expect(agent.sets).toEqual([['mode', 'bypassPermissions'], ['mode', 'default']]);
	});

	it('skips an option or a value the session does not offer, and still runs the turn', async () => {
		const missing = scripted('claude', []);
		const noValue = scripted('codex', [{ ...MODE_OPTION, options: [{ value: 'read-only', name: 'Read only' }] }]);

		const first = turnWith(missing.runs, (await create(missing.runs)).runId, policyOf('allowAll'));
		const second = turnWith(noValue.runs, (await create(noValue.runs)).runId, policyOf('allowAll'));
		await Promise.all([first.done, second.done]);

		expect(missing.agent.sets).toEqual([]);
		expect(noValue.agent.sets).toEqual([]);
		expect(first.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
		expect(second.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('sets nothing for an agent the registry gives no modes', async () => {
		const { runs, agent } = scripted('mock');

		await turnWith(runs, (await create(runs)).runId, policyOf('allowAll')).done;

		expect(agent.sets).toEqual([]);
	});

	it('answers a permission itself under Allow all, preferring allow_once', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (_session, handlers) => {
			await agent.ask(handlers, ['allow_once', 'allow_always', 'reject_once']);
			await agent.ask(handlers, ['reject_once', 'allow_always']);
		};

		const turn = turnWith(runs, (await create(runs)).runId, policyOf('allowAll'));
		await turn.done;

		expect(agent.answers).toEqual([{ optionId: 'allow_once' }, { optionId: 'allow_always' }]);
		expect(turn.events.some(event => event.type === 'request')).toBe(false);
	});

	it('forwards a permission with no allow option to the client under Allow all', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = (_session, handlers) => agent.ask(handlers, ['reject_once']);

		const { runId } = await create(runs);
		const turn = turnWith(runs, runId, policyOf('allowAll'));
		const request = await requestOf(turn, 'permission');
		if (request.kind !== 'permission') {
			throw new Error('Expected a permission request.');
		}
		runs.reply(runId, { id: request.id, permission: { optionId: 'reject_once' } });
		await turn.done;

		expect(agent.answers).toEqual([{ optionId: 'reject_once' }]);
	});

	it('reads the level again for each permission of a turn', async () => {
		const { runs, agent } = scripted('mock');
		const policy = policyOf('manual');
		const turns: Turn[] = [];
		let runId = '';
		agent.script = async (_session, handlers) => {
			const first = agent.ask(handlers, ['allow_once', 'reject_once']);
			const request = await requestOf(turns[0], 'permission');
			if (request.kind === 'permission') {
				runs.reply(runId, { id: request.id, permission: { optionId: 'reject_once' } });
			}
			await first;
			policy.level = 'allowAll';
			await agent.ask(handlers, ['allow_once', 'reject_once']);
		};

		runId = (await create(runs)).runId;
		const turn = turnWith(runs, runId, policy);
		turns.push(turn);
		await turn.done;

		expect(agent.answers).toEqual([{ optionId: 'reject_once' }, { optionId: 'allow_once' }]);
		expect(turn.events.filter(event => event.type === 'request')).toHaveLength(1);
	});

	it('lets a child follow the Allow all of its parent\'s turn, and ask under Manual', async () => {
		const { runs, agent } = scripted('mock');
		const { runId: parent } = await create(runs);
		const { runId: child } = await create(runs, { parentId: parent, depth: 1 });
		const policy = policyOf('allowAll');
		let release = (): void => undefined;
		agent.script = (sessionId, handlers) => sessionId === 's1'
			? new Promise<void>(resolve => { release = resolve; })
			: agent.ask(handlers, ['allow_once', 'reject_once']);

		const parentTurn = turnWith(runs, parent, policy);
		const childTurn = turnWith(runs, child);
		await childTurn.done;
		expect(agent.answers).toEqual([{ optionId: 'allow_once' }]);
		expect(childTurn.events.some(event => event.type === 'request')).toBe(false);

		policy.level = 'manual';
		const asking = turnWith(runs, child);
		await requestOf(asking, 'permission');
		runs.cancel(child);
		release();
		await Promise.all([asking.done, parentTurn.done]);
	});
});

const AUTOPILOT: TurnPolicy = { approval: () => 'manual', mode: () => 'autopilot' };

const emit = (handlers: PromptHandlers, update: Record<string, unknown>): void => handlers.onUpdate?.(update as never);
const toolCall = (id: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({ sessionUpdate: 'tool_call', toolCallId: id, name: 'Bash', title: 'Bash', status: 'pending', ...fields });
const promptsOf = (agent: ScriptedAgent, session = 's1'): string[] => agent.prompted.filter(prompt => prompt.session === session).map(prompt => prompt.text);
const updatesOf = (events: readonly RunEventWire[], id: string): unknown[] => events.filter(event => event.type === 'update' && event.update.toolCallId === id);

/** The agent calls the hub's `task_complete`, as its first run's bridge serves it. */
const callTaskComplete = (agent: ScriptedAgent): Promise<unknown> => agent.bridges[0].call(TASK_COMPLETE, { summary: 'done' }, new AbortController().signal);

describe('Autopilot', () => {
	it('offers task_complete on every run, at the depth limit too', async () => {
		const { runs, agent } = scripted('mock');
		const { runId } = await create(runs);
		await create(runs, { parentId: runId, depth: MAX_SUBAGENT_DEPTH });

		expect(agent.bridges[0].tools.map(tool => tool.name)).toContain(TASK_COMPLETE);
		expect(agent.bridges[1].tools.map(tool => tool.name)).toEqual([TASK_COMPLETE]);
	});

	it('sends a nudge, announced by a notice, when the agent stops without calling task_complete', async () => {
		const { runs, agent } = scripted('mock');

		const turn = turnWith(runs, (await create(runs)).runId, AUTOPILOT);
		await turn.done;

		expect(promptsOf(agent)).toEqual(['go', NUDGE_TEXT]);
		const noticeAt = turn.events.findIndex(event => event.type === 'notice' && event.text === NUDGE_NOTICE);
		expect(noticeAt).toBeGreaterThanOrEqual(0);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
		const prompts = agent.logged.filter(entry => entry.type === 'prompt');
		expect(prompts.at(-1)).toMatchObject({ prompt: [{ type: 'text', text: NUDGE_TEXT }] });
	});

	it('ends the turn at task_complete, with no nudge and none of its updates sent', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (_session, handlers) => {
			emit(handlers, toolCall('done1', { name: TASK_COMPLETE, title: TASK_COMPLETE }));
			const result = await callTaskComplete(agent);
			expect(result).toMatchObject({ content: [{ type: 'text', text: 'Marked complete.' }] });
			emit(handlers, { sessionUpdate: 'tool_call_update', toolCallId: 'done1', name: TASK_COMPLETE, status: 'completed' });
		};

		const turn = turnWith(runs, (await create(runs)).runId, AUTOPILOT);
		await turn.done;

		expect(promptsOf(agent)).toEqual(['go']);
		expect(updatesOf(turn.events, 'done1')).toEqual([]);
		expect(turn.events.some(event => event.type === 'notice')).toBe(false);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('ends the turn at an answer to a nudge that made no tool calls', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (_session, handlers) => {
			if (agent.prompted.length === 1) {
				emit(handlers, toolCall('a'));
			}
		};

		const turn = turnWith(runs, (await create(runs)).runId, AUTOPILOT);
		await turn.done;

		expect(promptsOf(agent)).toEqual(['go', NUDGE_TEXT]);
		expect(turn.events.filter(event => event.type === 'notice')).toHaveLength(1);
	});

	it('nudges an agent that calls a tool on every answer exactly ten times, then ends the turn', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = (_session, handlers) => {
			emit(handlers, toolCall(`t${agent.prompted.length}`));
			return Promise.resolve();
		};

		const turn = turnWith(runs, (await create(runs)).runId, AUTOPILOT);
		await turn.done;

		expect(MAX_NUDGES).toBe(10);
		expect(promptsOf(agent)).toHaveLength(1 + MAX_NUDGES);
		expect(turn.events.filter(event => event.type === 'notice')).toHaveLength(MAX_NUDGES);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('does not nudge an interactive turn, and hides a task_complete call that ends nothing', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (_session, handlers) => {
			emit(handlers, toolCall('done1', { name: TASK_COMPLETE, title: TASK_COMPLETE }));
			await callTaskComplete(agent);
			emit(handlers, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } });
		};

		const turn = turnWith(runs, (await create(runs)).runId);
		await turn.done;

		expect(promptsOf(agent)).toEqual(['go']);
		expect(updatesOf(turn.events, 'done1')).toEqual([]);
		expect(messageOf(turn.events)).toBe('after');
	});

	it('approves a permission for the hidden task_complete call itself, even under Manual', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (_session, handlers) => {
			emit(handlers, toolCall('done1', { name: TASK_COMPLETE, title: TASK_COMPLETE }));
			await agent.ask(handlers, ['allow_once', 'reject_once'], 'done1');
		};

		const turn = turnWith(runs, (await create(runs)).runId);
		await turn.done;

		expect(agent.answers).toEqual([{ optionId: 'allow_once' }]);
		expect(turn.events.some(event => event.type === 'request')).toBe(false);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('never nudges a child run, though its parent is in Autopilot', async () => {
		const { runs, agent } = scripted('mock');
		const { runId: parent } = await create(runs);
		const { runId: child } = await create(runs, { parentId: parent, depth: 1 });
		let release = (): void => undefined;
		agent.script = sessionId => sessionId === 's1' && promptsOf(agent).length === 1 ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve();

		const parentTurn = turnWith(runs, parent, AUTOPILOT);
		await turnWith(runs, child).done;

		expect(promptsOf(agent, 's2')).toEqual(['go']);
		release();
		await parentTurn.done;
	});

	it('ends the turn as cancelled, with no further nudge, when it is cancelled while a nudge runs', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (_session, handlers) => {
			if (agent.prompted.length === 2) {
				await new Promise<void>(resolve => handlers.token?.onCancellationRequested(resolve));
			}
		};

		const { runId } = await create(runs);
		const turn = turnWith(runs, runId, AUTOPILOT);
		await until(() => agent.prompted.length === 2 ? true : undefined, 'the nudge prompt');
		runs.cancel(runId);
		await turn.done;

		expect(promptsOf(agent)).toEqual(['go', NUDGE_TEXT]);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
		expect(turn.events.filter(event => event.type === 'notice')).toHaveLength(1);
	});

	it('ends the turn as cancelled when an agent answers end_turn to a nudge it was cancelled during', async () => {
		const { runs, agent } = scripted('mock');
		agent.reportsCancel = false;
		agent.script = async (_session, handlers) => {
			if (agent.prompted.length === 2) {
				await new Promise<void>(resolve => handlers.token?.onCancellationRequested(resolve));
			}
		};

		const { runId } = await create(runs);
		const turn = turnWith(runs, runId, AUTOPILOT);
		await until(() => agent.prompted.length === 2 ? true : undefined, 'the nudge prompt');
		runs.cancel(runId);
		await turn.done;

		expect(promptsOf(agent)).toEqual(['go', NUDGE_TEXT]);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
	});

	it('does not nudge again when the answer to a child notice made no tool calls', async () => {
		const { runs, agent } = scripted('mock');
		agent.script = async (session, handlers) => {
			if (session !== 's1' || promptsOf(agent).length !== 2) {
				return;
			}
			// The answer to the first nudge acts, and starts a background child.
			emit(handlers, toolCall('a'));
			await agent.bridges[0].call('task', { name: 'worker', description: 'Works', prompt: 'work', mode: 'background' }, new AbortController().signal);
		};

		const turn = turnWith(runs, (await create(runs)).runId, AUTOPILOT);
		await turn.done;

		expect(promptsOf(agent)).toHaveLength(3);
		expect(promptsOf(agent).filter(prompt => prompt === NUDGE_TEXT)).toHaveLength(1);
		expect(turn.events.filter(event => event.type === 'notice')).toHaveLength(1);
		expect(turn.events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('answers task_complete on a run at the subagent depth limit, and marks its turn complete', async () => {
		const { runs, agent } = scripted('mock');
		const { runId: parent } = await create(runs);
		const { runId: child } = await create(runs, { parentId: parent, depth: MAX_SUBAGENT_DEPTH });
		let result: unknown;
		let completed: boolean | undefined;
		agent.script = async session => {
			if (session === 's2') {
				result = await agent.bridges[1].call(TASK_COMPLETE, { summary: 'done' }, new AbortController().signal);
				completed = (runs as unknown as { runs: Map<string, { turn?: { completed: boolean } }> }).runs.get(child)?.turn?.completed;
			}
		};

		await turnWith(runs, child).done;

		expect(result).toMatchObject({ content: [{ type: 'text', text: 'Marked complete.' }] });
		expect(completed).toBe(true);
	});

	describe('through a tool catalog', () => {
		const catalogCall = { name: 'mcp__hub__call_tool', title: 'call_tool' };
		const target = { rawInput: { name: TASK_COMPLETE, argumentsJson: '{}' } };

		it('keeps sending the updates of a call already shown before it was known as task_complete, so its card completes', async () => {
			const { runs, agent } = scripted('claude');
			agent.script = (_session, handlers) => {
				emit(handlers, toolCall('k1', catalogCall));
				emit(handlers, { sessionUpdate: 'tool_call_update', toolCallId: 'k1', ...catalogCall, ...target });
				emit(handlers, { sessionUpdate: 'tool_call_update', toolCallId: 'k1', ...catalogCall, status: 'completed' });
				return Promise.resolve();
			};

			const turn = turnWith(runs, (await create(runs)).runId);
			await turn.done;

			expect(updatesOf(turn.events, 'k1')).toHaveLength(3);
		});

		it('hides a call known as task_complete from its first update, throughout', async () => {
			const { runs, agent } = scripted('claude');
			agent.script = (_session, handlers) => {
				emit(handlers, toolCall('k2', { ...catalogCall, ...target }));
				emit(handlers, { sessionUpdate: 'tool_call_update', toolCallId: 'k2', ...catalogCall, status: 'completed' });
				return Promise.resolve();
			};

			const turn = turnWith(runs, (await create(runs)).runId);
			await turn.done;

			expect(updatesOf(turn.events, 'k2')).toEqual([]);
		});
	});
});


const textOf = (result: unknown): string => ((result as { content: Array<{ text: string }> }).content[0]).text;

/** A switchable group of one tool, `ping`, that answers with its own name and the run. */
function extraGroup(overrides: Partial<HubToolGroup> = {}): HubToolGroup {
	return {
		id: 'extra', label: 'Extra', required: false, names: ['ping'],
		toolsFor: () => [{ name: 'ping', description: 'Pings', inputSchema: { type: 'object', properties: {} } }],
		call: (_name, _input, call) => Promise.resolve({ content: [{ type: 'text', text: `pong:${call.runId}` }] }),
		...overrides,
	};
}

describe('hub tool groups', () => {
	it('offers task_complete and the subagent tools exactly as before', async () => {
		const { runs, agent } = scripted('mock');
		await create(runs);

		expect(agent.bridges[0].tools.map(tool => tool.name)).toEqual([TASK_COMPLETE, 'task', 'read_agent', 'write_agent', 'list_agents', 'stop_agent']);
	});

	it('offers a registered group\'s tools and routes its calls to it', async () => {
		const { runs, agent } = scripted('mock');
		runs.hubGroups.register(extraGroup());
		const { runId } = await create(runs);
		let result: unknown;
		agent.script = async () => { result = await agent.bridges[0].call('ping', {}, new AbortController().signal); };

		await turnWith(runs, runId).done;

		expect(agent.bridges[0].tools.map(tool => tool.name)).toContain('ping');
		expect(textOf(result)).toBe(`pong:${runId}`);
	});

	it('leaves out a switchable group the account switched off, on the next run only', async () => {
		let off: string[] = [];
		const { runs, agent } = scripted('mock', [MODE_OPTION], { hubGroupsOff: () => off });
		runs.hubGroups.register(extraGroup());
		await create(runs);
		off = ['extra'];

		await turnWith(runs, (await create(runs)).runId).done;
		await create(runs);

		expect(agent.bridges[0].tools.map(tool => tool.name)).toContain('ping');
		expect(agent.bridges[2].tools.map(tool => tool.name)).not.toContain('ping');
	});

	it('offers the Usage group to a run and leaves it out once switched off', async () => {
		let off: string[] = [];
		const { runs, agent } = scripted('mock', [MODE_OPTION], { hubGroupsOff: () => off });
		runs.hubGroups.register(usageToolGroup(() => []));
		await create(runs);
		off = ['usage'];

		await create(runs);

		const first = agent.bridges[0].tools.map(tool => tool.name);
		expect(first).toEqual([TASK_COMPLETE, 'task', 'read_agent', 'write_agent', 'list_agents', 'stop_agent', 'usage']);
		expect(agent.bridges[1].tools.map(tool => tool.name)).toEqual(first.slice(0, -1));
	});

	it('still offers a required group the account lists as off', async () => {
		const { runs, agent } = scripted('mock', [MODE_OPTION], { hubGroupsOff: () => ['extra', 'autopilot', 'subagents'] });
		runs.hubGroups.register(extraGroup({ required: true }));
		await create(runs);

		expect(agent.bridges[0].tools.map(tool => tool.name)).toEqual([TASK_COMPLETE, 'task', 'read_agent', 'write_agent', 'list_agents', 'stop_agent', 'ping']);
	});

	it('a hub tool wins over a client tool of the same name', async () => {
		const { runs, agent } = scripted('mock');
		runs.hubGroups.register(extraGroup());
		const { runId } = await runs.create({ model: 'm', cwd: '.', preset: '', clientTools: [{ ...TOOL, name: 'ping' }] });
		let result: unknown;
		agent.script = async () => { result = await agent.bridges[0].call('ping', {}, new AbortController().signal); };

		await turnWith(runs, runId).done;

		expect(agent.bridges[0].tools.filter(tool => tool.name === 'ping')).toHaveLength(1);
		expect(textOf(result)).toBe(`pong:${runId}`);
	});

	it('asks once for a tool that confirms itself, whatever the approval', async () => {
		const { runs, agent } = scripted('mock');
		runs.hubGroups.register(extraGroup({
			confirms: ['ping'],
			call: async (_name, _input, call) => ({ content: [{ type: 'text', text: String(await call.confirm('Delete', 'x')) }] }),
		}));
		const answers: string[] = [];
		const results: unknown[] = [];
		agent.script = async () => { results.push(await agent.bridges.at(-1)!.call('ping', {}, new AbortController().signal)); };

		for (const optionId of ['allow', 'reject']) {
			const { runId } = await create(runs);
			const turn = turnWith(runs, runId, policyOf('allowAll'));
			const request = await requestOf(turn, 'permission');
			if (request.kind !== 'permission') {
				throw new Error('Expected a permission request.');
			}
			answers.push(request.options.map(option => option.optionId).join());
			runs.reply(runId, { id: request.id, permission: { optionId } });
			await turn.done;
			expect(turn.events.filter(event => event.type === 'request')).toHaveLength(1);
		}

		expect(answers).toEqual(['allow,reject', 'allow,reject']);
		expect(results.map(textOf)).toEqual(['true', 'false']);
	});

	it('answers the agent\'s own permission request for a confirming tool without an event', async () => {
		const { runs, agent } = scripted('claude');
		runs.hubGroups.register(extraGroup({ confirms: ['ping'] }));
		agent.script = async (_session, handlers) => {
			emit(handlers, toolCall('p1', { name: 'mcp__hub__ping', title: 'ping' }));
			await agent.ask(handlers, ['allow_once', 'reject_once'], 'p1');
		};

		const turn = turnWith(runs, (await create(runs)).runId, policyOf('manual'));
		await turn.done;

		expect(agent.answers).toEqual([{ optionId: 'allow_once' }]);
		expect(turn.events.some(event => event.type === 'request')).toBe(false);
	});

	it('a late call with no turn running returns an error result', async () => {
		const { runs, agent } = scripted('mock');
		let called = 0;
		runs.hubGroups.register(extraGroup({ call: () => { called++; return Promise.resolve({ content: [] }); } }));
		const { runId } = await create(runs);
		await turnWith(runs, runId).done;

		const result = await agent.bridges[0].call('ping', {}, new AbortController().signal);

		expect(result).toMatchObject({ isError: true });
		expect(called).toBe(0);
	});
});
