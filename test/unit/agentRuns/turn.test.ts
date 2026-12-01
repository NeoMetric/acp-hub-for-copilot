/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { EditApplier, type EditPorts } from '../../../src/hosts/vscode/agentRuns/edits';
import { RunItemStore } from '../../../src/hosts/vscode/agentRuns/itemStore';
import { RunRenderer } from '../../../src/hosts/vscode/agentRuns/render';
import { RequestAnswerer, type RequestPorts } from '../../../src/hosts/vscode/agentRuns/requests';
import { RunClosedError, type RunsClient } from '../../../src/hosts/vscode/agentRuns/runsClient';
import { presetFor, runTurn, type TurnInput } from '../../../src/hosts/vscode/agentRuns/turn';
import type { RunCreateWire, RunEventWire, RunLogWire, RunPromptWire, RunReplyWire } from '../../../src/hosts/http/wire';

const RESOURCE = 'acp-hub:/chat-1';

type PromptScript = (runId: string, input: RunPromptWire, onEvent: (event: RunEventWire) => void, signal: AbortSignal) => Promise<void>;

function say(text: string): RunEventWire {
	return { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } };
}

const END: RunEventWire = { type: 'end', stopReason: 'end_turn' };

class FakeClient implements RunsClient {
	readonly created: RunCreateWire[] = [];
	readonly prompts: Array<{ runId: string; input: RunPromptWire }> = [];
	readonly cancels: string[] = [];
	readonly replies: RunReplyWire[] = [];
	readonly scripts: PromptScript[] = [];
	readonly logs = new Map<string, RunLogWire>();
	private runs = 0;

	options(): never { throw new Error('unused'); }
	create(input: RunCreateWire): Promise<{ runId: string; agent: string; model: string; preset: string }> {
		this.created.push(input);
		const runId = `run-${++this.runs}`;
		return Promise.resolve({ runId, agent: 'x', model: input.model, preset: input.preset });
	}
	async prompt(runId: string, input: RunPromptWire, onEvent: (event: RunEventWire) => void, signal: AbortSignal): Promise<void> {
		this.prompts.push({ runId, input });
		const script = this.scripts.shift() ?? (async (_id, _input, emit) => { emit(say('ok')); emit(END); });
		await script(runId, input, onEvent, signal);
	}
	readonly replyRuns: string[] = [];
	reply(runId: string, reply: RunReplyWire): Promise<void> { this.replyRuns.push(runId); this.replies.push(reply); return Promise.resolve(); }
	cancel(runId: string): Promise<void> { this.cancels.push(runId); return Promise.resolve(); }
	close(): Promise<void> { return Promise.resolve(); }
	log(runId: string): Promise<RunLogWire | undefined> { return Promise.resolve(this.logs.get(runId)); }
}

/** What the edit ports do; a test sets `gate` to hold each edit until it is released. */
function editPorts(): { applied: string[]; gate: { wait: Promise<void> }; ports: EditPorts } {
	const applied: string[] = [];
	const gate = { wait: Promise.resolve() };
	return {
		applied, gate,
		ports: {
			read: () => Promise.resolve(null),
			write: () => Promise.resolve(),
			externalEdit: async (path, change) => { await gate.wait; await change(); applied.push(path); return undefined; },
		},
	};
}

const EDIT: RunEventWire = { type: 'edit', edit: { toolCallId: 'e1', path: '/w/a.txt', before: 'a', after: 'b' } };

function setup(confirm: RequestPorts['confirm'] = () => Promise.resolve(true), invokeTool: RequestPorts['invokeTool'] = () => Promise.resolve({ content: [] })) {
	const client = new FakeClient();
	const edited = editPorts();
	const state = new Map<string, unknown>();
	const items = new RunItemStore({
		get: <T>(key: string, fallback: T): T => state.has(key) ? state.get(key) as T : fallback,
		update: (key, value) => { state.set(key, JSON.parse(JSON.stringify(value))); return Promise.resolve(); },
	});
	const shown: string[] = [];
	const drawn: string[] = [];
	const renderer = new RunRenderer({ markdown: text => shown.push(text), thinking: () => undefined, toolCard: card => { drawn.push(card.id); }, plan: () => undefined }, { live: true });
	const answerer = new RequestAnswerer({ confirm, invokeTool }, () => ({ approveAll: false, editRules: {} }), new Set());
	return { client, items, shown, drawn, edited, ports: { client, items, answerer, renderer, edits: new EditApplier(edited.ports, () => undefined) } };
}

function input(overrides: Partial<TurnInput> = {}): TurnInput {
	return { resource: RESOURCE, model: 'claude/sonnet', agentKey: 'claude', preset: 'agent-tools', cwd: '/w', prompt: [{ type: 'text', text: 'hello' }], clientTools: [], ...overrides };
}

async function openChat(items: RunItemStore): Promise<void> {
	await items.add({ resource: RESOURCE, label: 'chat', runs: [], created: 1 });
}

function earlierLog(runId: string): RunLogWire {
	return { runId, agent: 'claude', model: 'claude/sonnet', preset: 'agent-tools', entries: [{ at: 1, turn: 1, type: 'prompt', prompt: [{ type: 'text', text: 'earlier question' }] }, { at: 2, turn: 1, type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } } }] };
}

const NEVER = new AbortController().signal;

describe('runTurn', () => {
	it('opens a run on the first turn, stores the agent and preset, sends no transcript, and renders the answer', async () => {
		const { client, items, ports, shown } = setup();
		await openChat(items);

		const result = await runTurn(ports, input({ clientTools: [{ name: 't', description: 'd', inputSchema: {}, category: 'other' }], instructions: [{ id: 'i', text: 'be brief' }] }), NEVER);

		expect(result).toEqual({ stopReason: 'end_turn' });
		expect(client.created).toEqual([expect.objectContaining({ model: 'claude/sonnet', cwd: '/w', preset: 'agent-tools', instructions: [{ id: 'i', text: 'be brief' }] })]);
		expect(client.prompts[0].input.prompt).toEqual([{ type: 'text', text: 'hello' }]);
		expect(items.get(RESOURCE)).toMatchObject({ runs: ['run-1'], agent: 'claude', preset: 'agent-tools' });
		expect(shown).toEqual(['ok']);
	});

	it('the prompt carries the request id', async () => {
		const { client, items, ports } = setup();
		await openChat(items);

		await runTurn(ports, input({ requestId: 'req-1' }), NEVER);

		expect(client.prompts[0].input.requestId).toBe('req-1');
	});

	it('reuses the run on the second turn', async () => {
		const { client, items, ports } = setup();
		await openChat(items);

		await runTurn(ports, input(), NEVER);
		await runTurn(ports, input(), NEVER);

		expect(client.created).toHaveLength(1);
		expect(client.prompts.map(prompt => prompt.runId)).toEqual(['run-1', 'run-1']);
	});

	it('continues in a new run with a transcript when the run was closed, and the turn succeeds', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		await runTurn(ports, input(), NEVER);
		client.logs.set('run-1', earlierLog('run-1'));
		client.scripts.push(() => Promise.reject(new RunClosedError('closed')));

		const result = await runTurn(ports, input({ prompt: [{ type: 'text', text: 'next' }] }), NEVER);

		expect(result).toEqual({ stopReason: 'end_turn' });
		expect(client.created).toHaveLength(2);
		const resent = client.prompts.at(-1)!;
		expect(resent.runId).toBe('run-2');
		expect(resent.input.prompt[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^This conversation continues from an earlier session\./) });
		expect(resent.input.prompt.at(-1)).toEqual({ type: 'text', text: 'next' });
		expect(items.get(RESOURCE)?.runs).toEqual(['run-1', 'run-2']);
	});

	it('continues in a new run with the transcript when the chat points at a run an earlier server held', async () => {
		const { client, items, ports } = setup();
		await items.add({ resource: RESOURCE, label: 'chat', runs: ['old-run'], agent: 'claude', preset: 'agent-tools', created: 1 });
		client.logs.set('old-run', earlierLog('old-run'));
		client.scripts.push(() => Promise.reject(new RunClosedError('Unknown run.')));

		const result = await runTurn(ports, input(), NEVER);

		expect(result).toEqual({ stopReason: 'end_turn' });
		expect(client.created).toHaveLength(1);
		expect(client.prompts.at(-1)!.runId).toBe('run-1');
		expect(client.prompts.at(-1)!.input.prompt[0]).toMatchObject({ text: expect.stringContaining('earlier answer') });
		expect(items.get(RESOURCE)?.runs).toEqual(['old-run', 'run-1']);
	});

	it('gives up when the new run is closed too', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		await runTurn(ports, input(), NEVER);
		client.scripts.push(() => Promise.reject(new RunClosedError('closed')), () => Promise.reject(new RunClosedError('closed again')));

		await expect(runTurn(ports, input(), NEVER)).rejects.toBeInstanceOf(RunClosedError);
	});

	it('opens a run on the new agent, with the transcript and the same preset, when the model is of another agent', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		await runTurn(ports, input({ preset: 'client-tools' }), NEVER);
		client.logs.set('run-1', earlierLog('run-1'));

		// The dropdown now says something else; the chat keeps the preset its first turn chose.
		await runTurn(ports, input({ model: 'codex/terra', agentKey: 'codex', preset: 'agent-tools' }), NEVER);

		expect(client.created.at(-1)).toMatchObject({ model: 'codex/terra', preset: 'client-tools' });
		expect(client.prompts.at(-1)!.input.prompt[0]).toMatchObject({ text: expect.stringContaining('earlier answer') });
		expect(items.get(RESOURCE)).toMatchObject({ agent: 'codex', preset: 'client-tools', runs: ['run-1', 'run-2'] });
	});

	it('answers a permission request and replies with the answer', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'request', request: { kind: 'permission', id: 'q1', title: 'Fetch', permissionKind: 'fetch', options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
			await new Promise(resolve => setTimeout(resolve, 20));
			emit(END);
		});

		await runTurn(ports, input(), NEVER);

		expect(client.replies).toEqual([{ id: 'q1', permission: { optionId: 'yes' } }]);
	});

	it('a permission reply waits for edits queued before it', async () => {
		const { client, items, ports, edited } = setup();
		await openChat(items);
		let release: () => void = () => undefined;
		edited.gate.wait = new Promise<void>(resolve => { release = resolve; });
		const repliesWhileHeld: number[] = [];
		client.scripts.push(async (_id, _input, emit) => {
			emit(EDIT);
			emit({ type: 'request', request: { kind: 'permission', id: 'q1', title: 'Fetch', permissionKind: 'fetch', options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
			await new Promise(resolve => setTimeout(resolve, 30));
			repliesWhileHeld.push(client.replies.length, edited.applied.length);
			release();
			await new Promise(resolve => setTimeout(resolve, 30));
			emit(END);
		});

		await runTurn(ports, input(), NEVER);

		expect(repliesWhileHeld).toEqual([0, 0]);
		expect(edited.applied).toEqual(['/w/a.txt']);
		expect(client.replies).toEqual([{ id: 'q1', permission: { optionId: 'yes' } }]);
	});

	it('a client tool call does not run until the edits queued before it are applied', async () => {
		const order: string[] = [];
		const { client, items, ports, edited } = setup(undefined, () => { order.push('tool'); return Promise.resolve({ content: [] }); });
		await openChat(items);
		let release: () => void = () => undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		edited.gate.wait = gate.then(() => { order.push('edit applied'); });
		client.scripts.push(async (_id, _input, emit) => {
			emit(EDIT);
			emit({ type: 'request', request: { kind: 'client_tool_call', id: 'c1', name: 'run_in_terminal', input: {} } });
			await new Promise(resolve => setTimeout(resolve, 30));
			order.push('waited');
			release();
			await new Promise(resolve => setTimeout(resolve, 30));
			emit(END);
		});

		await runTurn(ports, input(), NEVER);

		expect(order).toEqual(['waited', 'edit applied', 'tool']);
	});

	it('draws an edit card whose call was still pending when the stream ended', async () => {
		const { client, items, ports, drawn } = setup();
		await openChat(items);
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'e9', title: 'Edit z', kind: 'edit', status: 'pending' } });
			emit(END);
		});

		await runTurn(ports, input(), NEVER);

		expect(drawn).toEqual(['e9']);
	});

	it('a cancelled turn still finishes its queued edits', async () => {
		const { client, items, ports, edited } = setup();
		await openChat(items);
		const abort = new AbortController();
		let release: () => void = () => undefined;
		edited.gate.wait = new Promise<void>(resolve => { release = resolve; });
		client.scripts.push(async (_id, _input, emit) => {
			emit(EDIT);
			abort.abort();
			emit({ type: 'end', stopReason: 'cancelled' });
			setTimeout(release, 30);
		});

		const result = await runTurn(ports, input(), abort.signal);

		expect(result).toEqual({ stopReason: 'cancelled' });
		expect(edited.applied).toEqual(['/w/a.txt']);
	});

	it('cancels once, rejects the pending permission, and resolves when aborted while a card is open', async () => {
		let release: () => void = () => undefined;
		const { client, items, ports } = setup(() => new Promise(resolve => { release = () => resolve(true); }));
		await openChat(items);
		const abort = new AbortController();
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'request', request: { kind: 'permission', id: 'q1', title: 'Fetch', permissionKind: 'fetch', options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
			while (client.cancels.length === 0) {
				await new Promise(resolve => setTimeout(resolve, 5));
			}
			release();
			emit({ type: 'end', stopReason: 'cancelled' });
		});

		const turn = runTurn(ports, input(), abort.signal);
		setTimeout(() => abort.abort(), 30);
		const result = await turn;

		expect(result).toEqual({ stopReason: 'cancelled' });
		expect(client.cancels).toEqual(['run-1']);
		expect(client.replies).toEqual([{ id: 'q1', permission: { optionId: 'no' } }]);
	});

	it('sends nothing when it was stopped before it started', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		const abort = new AbortController();
		abort.abort();

		const result = await runTurn(ports, input(), abort.signal);

		expect(result).toEqual({ stopReason: 'cancelled' });
		expect(client.created).toEqual([]);
		expect(client.prompts).toEqual([]);
		expect(client.cancels).toEqual([]);
	});

	it('sends no prompt when it was stopped while the run was being opened', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		const abort = new AbortController();
		const create = client.create.bind(client);
		client.create = async input => { const created = await create(input); abort.abort(); return created; };

		const result = await runTurn(ports, input(), abort.signal);

		expect(result).toEqual({ stopReason: 'cancelled' });
		expect(client.prompts).toEqual([]);
	});

	it('sends no second prompt when it was stopped as the first one found the run closed', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		await runTurn(ports, input(), NEVER);
		const abort = new AbortController();
		client.scripts.push(() => { abort.abort(); return Promise.reject(new RunClosedError('closed')); });

		const result = await runTurn(ports, input(), abort.signal);

		expect(result).toEqual({ stopReason: 'cancelled' });
		expect(client.prompts).toHaveLength(2);
		expect(client.created).toHaveLength(1);
	});

	it('a child\'s permission is answered on the child\'s run', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		const request: RunEventWire = { type: 'request', request: { kind: 'permission', id: 'q1', title: 'Fetch', permissionKind: 'fetch', options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } };
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'child', agentId: 'child-1', toolCallId: 'T', event: request });
			await new Promise(resolve => setTimeout(resolve, 20));
			emit(END);
		});

		await runTurn(ports, input(), NEVER);

		expect(client.replyRuns).toEqual(['child-1']);
		expect(client.replies).toEqual([{ id: 'q1', permission: { optionId: 'yes' } }]);
	});

	it('a grandchild\'s client tool call is answered on the grandchild\'s run', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'child', agentId: 'child-1', toolCallId: 'T', event: { type: 'child', agentId: 'grand-1', toolCallId: 'T2', event: { type: 'request', request: { kind: 'client_tool_call', id: 'c1', name: 'read_file', input: {} } } } });
			await new Promise(resolve => setTimeout(resolve, 20));
			emit(END);
		});

		await runTurn(ports, input(), NEVER);

		expect(client.replyRuns).toEqual(['grand-1']);
		expect(client.replies).toEqual([{ id: 'c1', toolResult: { content: [] } }]);
	});

	it('a child\'s edit goes through the edit queue, and its edit id is stored under the child\'s card id', async () => {
		const { client, items, ports, shown } = setup();
		await openChat(items);
		const applied: string[] = [];
		const stored: Array<[string, string, string]> = [];
		const edits = new EditApplier({ read: () => Promise.resolve(null), write: () => Promise.resolve(), externalEdit: async (path, change) => { await change(); applied.push(path); return 'id1'; } }, () => undefined, (toolCallId, path, editId) => stored.push([toolCallId, path, editId]));
		const drawn: string[] = [];
		const renderer = new RunRenderer({ markdown: text => shown.push(text), thinking: () => undefined, toolCard: card => { drawn.push(card.id); }, plan: () => undefined }, { live: true });
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' } } });
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: EDIT });
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' } } });
			emit(END);
		});

		await runTurn({ ...ports, edits, renderer }, input(), NEVER);

		expect(applied).toEqual(['/w/a.txt']);
		expect(stored).toEqual([['A:e1', '/w/a.txt', 'id1']]);
		expect(drawn).toEqual([]);
	});

	it('a child\'s steps are drawn nested, and its end and error events do not end or fail the turn', async () => {
		const { client, items, ports, shown } = setup();
		await openChat(items);
		const cards: Array<[string, string | undefined]> = [];
		const renderer = new RunRenderer({ markdown: text => shown.push(text), thinking: () => undefined, toolCard: card => { cards.push([card.id, card.parentToolCallId]); }, plan: () => undefined }, { live: true });
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'T', title: 'task', kind: 'other', status: 'pending' }, subagent: { name: 'worker' } });
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r', title: 'Read', kind: 'read', status: 'pending' } } });
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: say('child says') });
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'end', stopReason: 'cancelled' } });
			emit({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'error', message: 'child failed' } });
			emit(END);
		});

		const result = await runTurn({ ...ports, renderer }, input(), NEVER);

		expect(result).toEqual({ stopReason: 'end_turn' });
		expect(cards).toEqual([['T', undefined], ['A:r', 'T']]);
		expect(shown).toEqual([]);
	});

	it('a native child\'s update carries its parent call to the renderer', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		const cards: Array<[string, string | undefined]> = [];
		const renderer = new RunRenderer({ markdown: () => undefined, thinking: () => undefined, toolCard: card => { cards.push([card.id, card.parentToolCallId]); }, plan: () => undefined }, { live: true });
		client.scripts.push(async (_id, _input, emit) => {
			emit({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'agent1', title: 'Task', kind: 'think', status: 'pending' }, subagent: { name: 'Count' } });
			emit({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read', kind: 'read', status: 'pending' }, parentToolCallId: 'agent1' });
			emit(END);
		});

		await runTurn({ ...ports, renderer }, input(), NEVER);

		expect(cards).toEqual([['agent1', undefined], ['r1', 'agent1']]);
	});

	it('rejects with the message of an error event', async () => {
		const { client, items, ports } = setup();
		await openChat(items);
		client.scripts.push(async (_id, _input, emit) => { emit({ type: 'error', message: 'agent fell over' }); });

		await expect(runTurn(ports, input(), NEVER)).rejects.toThrow('agent fell over');
	});
});

describe('presetFor', () => {
	it('keeps the stored preset over a different selection', () => {
		expect(presetFor({ preset: 'client-tools' }, 'agent-tools')).toBe('client-tools');
	});

	it('takes the selection when nothing is stored', () => {
		expect(presetFor({}, 'agent-tools')).toBe('agent-tools');
		expect(presetFor(undefined, 'agent-tools')).toBe('agent-tools');
	});

	it('is undefined when there is neither, so the caller falls back to its default', () => {
		expect(presetFor({}, undefined)).toBeUndefined();
		expect(presetFor(undefined, undefined)).toBeUndefined();
	});
});