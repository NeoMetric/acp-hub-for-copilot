/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RunEventWire, RunPermissionOptionWire } from '../../../src/hosts/http/wire';
import { ChannelStore } from '../../../src/hosts/ahp/channels';
import { EditRecorder } from '../../../src/hosts/ahp/edits';
import { loadReducers, type ChatState, type Message } from '../../../src/hosts/ahp/protocol';
import { promptOf } from '../../../src/hosts/ahp/promptOf';
import { TerminalRecorder } from '../../../src/hosts/ahp/terminals';
import { ChildChats } from '../../../src/hosts/ahp/children';
import { NativeSessionUpdates } from '../../../src/engine/agentRuns/nativeSessionUpdates';
import { TurnTranslator, type TranslatorHooks } from '../../../src/hosts/ahp/turns';

function translator(): { turn: TurnTranslator; actions: Array<Record<string, unknown>> } {
	const actions: Array<Record<string, unknown>> = [];
	const turn = new TurnTranslator('ahp-chat:/c', 't1', action => { actions.push(action as unknown as Record<string, unknown>); }, { reply: () => undefined });
	return { turn, actions };
}

const update = (fields: Record<string, unknown>): RunEventWire => ({ type: 'update', update: fields });
const text = (value: string): RunEventWire => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
const types = (actions: Array<Record<string, unknown>>): unknown[] => actions.map(action => action.type);

const OPTIONS: RunPermissionOptionWire[] = [
	{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
	{ optionId: 'always', name: 'Always', kind: 'allow_always' },
	{ optionId: 'no', name: 'Reject', kind: 'reject_once' },
];

const permission = (options = OPTIONS, toolCallId: string | null = 'call-1'): RunEventWire =>
	({ type: 'request', request: { kind: 'permission', id: 'req-1', title: 'Write a.txt', permissionKind: 'edit', ...(toolCallId === null ? {} : { toolCallId }), options } });

describe('AHP turn translation', () => {
	it('streams agent text into one markdown part', () => {
		const { turn, actions } = translator();
		turn.event(text('he'));
		turn.event(text('llo'));

		expect(types(actions)).toEqual(['chat/responsePart', 'chat/delta', 'chat/delta']);
		const part = (actions[0].part as { kind: string; id: string; content: string });
		expect(part).toMatchObject({ kind: 'markdown', content: '' });
		expect(actions.slice(1).map(action => [action.partId, action.content])).toEqual([[part.id, 'he'], [part.id, 'llo']]);
		expect(actions.every(action => action.turnId === 't1')).toBe(true);
	});

	it('sends the context use as chat/usage', () => {
		const actions: Array<Record<string, unknown>> = [];
		const sizes: Array<[string, number]> = [];
		const turn = new TurnTranslator('ahp-chat:/c', 't1', action => { actions.push(action as unknown as Record<string, unknown>); }, { reply: () => undefined, usage: (model, size) => { sizes.push([model, size]); } }, 'codex/gpt');
		turn.event(update({ sessionUpdate: 'usage_update', used: 29835, size: 475000 }));

		expect(actions).toEqual([{ type: 'chat/usage', turnId: 't1', usage: { inputTokens: 29835, outputTokens: 0, model: 'codex/gpt' } }]);
		expect(sizes).toEqual([['codex/gpt', 475000]]);
	});

	it('ignores a usage update without numbers', () => {
		const actions: Array<Record<string, unknown>> = [];
		const turn = new TurnTranslator('ahp-chat:/c', 't1', action => { actions.push(action as unknown as Record<string, unknown>); }, { reply: () => undefined }, 'codex/gpt');
		turn.event(update({ sessionUpdate: 'usage_update' }));

		expect(actions).toEqual([]);
	});

	it('still sends chat/usage for a model nobody listed, and tells the hook once per update', () => {
		const actions: Array<Record<string, unknown>> = [];
		let hooked = 0;
		const turn = new TurnTranslator('ahp-chat:/c', 't1', action => { actions.push(action as unknown as Record<string, unknown>); }, { reply: () => undefined, usage: () => { hooked++; } }, 'unlisted/model');
		turn.event(update({ sessionUpdate: 'usage_update', used: 1, size: 10 }));

		expect(types(actions)).toEqual(['chat/usage']);
		expect(hooked).toBe(1);
	});

	it('opens a new markdown part after a tool call', () => {
		const { turn, actions } = translator();
		turn.event(text('a'));
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read' }));
		turn.event(text('b'));

		expect(actions.filter(action => action.type === 'chat/responsePart')).toHaveLength(2);
	});

	it('shows a notice as a system notification and starts a new part after it', () => {
		const { turn, actions } = translator();
		turn.event(text('a'));
		turn.event({ type: 'notice', text: 'Heads up' });
		turn.event(text('b'));

		const parts = actions.filter(action => action.type === 'chat/responsePart').map(action => action.part);
		expect(parts[1]).toEqual({ kind: 'systemNotification', content: 'Heads up' });
		expect(parts).toHaveLength(3);
	});

	it('streams thoughts as reasoning', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } }));
		turn.event(text('answer'));

		expect(types(actions)).toEqual(['chat/responsePart', 'chat/reasoning', 'chat/responsePart', 'chat/delta']);
		expect((actions[0].part as { kind: string }).kind).toBe('reasoning');
		expect(actions[1]).toMatchObject({ partId: (actions[0].part as { id: string }).id, content: 'hm' });
	});

	it('starts, readies and completes a tool call', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a.txt', kind: 'read', rawInput: { path: 'a.txt' } }));
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a.txt', kind: 'read' }));
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'one' } }, { type: 'content', content: { type: 'text', text: 'two' } }] }));

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady', 'chat/toolCallComplete']);
		expect(actions[0]).toMatchObject({ turnId: 't1', toolCallId: 'x', toolName: 'Read a.txt', displayName: 'Read a.txt' });
		expect(actions[1]).toMatchObject({ invocationMessage: 'Read a.txt', toolInput: '{"path":"a.txt"}', confirmed: 'not-needed' });
		expect(actions[2].result).toEqual({ success: true, pastTenseMessage: 'Read a.txt', content: [{ type: 'text', text: 'onetwo' }] });
	});

	it('names a tool call by the agent\'s tool name and shows its title', () => {
		const { turn, actions } = translator();
		turn.event({ type: 'update', toolName: 'Skill', update: { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Load skill', kind: 'other', rawInput: { skill: 'brainstorming' } } });

		expect(actions[0]).toMatchObject({ type: 'chat/toolCallStart', toolName: 'Skill', displayName: 'Load skill' });
		expect(actions[1]).toMatchObject({ type: 'chat/toolCallReady', invocationMessage: 'Load skill' });
	});

	it('fails a tool call that failed', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Run', kind: 'execute' }));
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'failed' }));

		expect((actions[2].result as { success: boolean }).success).toBe(false);
	});

	it('turns a permission request into a pending confirmation with mapped options', () => {
		const { turn, actions } = translator();
		turn.event(permission());

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady']);
		const ready = actions[1];
		expect(ready.confirmed).toBeUndefined();
		expect(ready).toMatchObject({ toolCallId: 'call-1', confirmationTitle: 'Write a.txt', invocationMessage: 'Write a.txt' });
		expect((ready.options as Array<{ id: string; kind: string; group: number }>).map(option => [option.id, option.kind])).toEqual([['allow', 'approve'], ['always', 'approve'], ['no', 'deny']]);
		const groups = (ready.options as Array<{ group: number }>).map(option => option.group);
		expect(new Set(groups).size).toBe(3);
		expect(turn.isPending('call-1')).toBe(true);
	});

	it('does not ready a tool call that is already waiting for confirmation', () => {
		const { turn, actions } = translator();
		turn.event(permission());
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Write a.txt', kind: 'edit' }));

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady']);
	});

	it('asks about a tool call that was already running', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Write', kind: 'edit' }));
		turn.event(permission());

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady', 'chat/toolCallReady']);
	});

	it('names a permission request without a tool call', () => {
		const { turn, actions } = translator();
		turn.event(permission(OPTIONS, null));

		expect(actions[0].toolCallId).toBe('permission-req-1');
	});

	it('answers the permission with the chosen option', () => {
		const { turn } = translator();
		turn.event(permission());

		expect(turn.confirm('call-1', 'always', true)).toEqual({ id: 'req-1', permission: { optionId: 'always' } });
		expect(turn.isPending('call-1')).toBe(false);
		expect(turn.confirm('call-1', 'allow', true)).toBeUndefined();
	});

	it('approves with the first allow option when none is chosen', () => {
		const { turn } = translator();
		turn.event(permission());

		expect(turn.confirm('call-1', undefined, true)).toEqual({ id: 'req-1', permission: { optionId: 'allow' } });
	});

	it('denies when the confirmation is not approved', () => {
		const { turn } = translator();
		turn.event(permission());
		expect(turn.confirm('call-1', undefined, false)).toEqual({ id: 'req-1', permission: { optionId: 'no' } });

		const other = translator().turn;
		other.event(permission(OPTIONS.slice(0, 2)));
		expect(other.confirm('call-1', undefined, false)).toEqual({ id: 'req-1', permission: { cancelled: true } });
	});

	it('ends the turn with turnComplete', () => {
		const { turn, actions } = translator();
		turn.event(text('x'));
		turn.event({ type: 'end', stopReason: 'end_turn' });
		turn.end();

		expect(types(actions).filter(type => type === 'chat/turnComplete')).toHaveLength(1);
		expect(actions.at(-1)).toMatchObject({ type: 'chat/turnComplete', turnId: 't1' });
		expect(typeof actions.at(-1)?.duration).toBe('number');
	});

	it('says nothing more once the turn was cancelled', () => {
		const { turn, actions } = translator();
		turn.cancel();
		turn.event(text('late'));
		turn.event({ type: 'end', stopReason: 'cancelled' });
		turn.end();

		expect(actions).toEqual([]);
	});

	it('no longer waits for a confirmation once the turn was cancelled or failed', () => {
		const cancelled = translator().turn;
		cancelled.event(permission());
		cancelled.cancel();
		expect(cancelled.isPending('call-1')).toBe(false);
		expect(cancelled.confirm('call-1', undefined, true)).toBeUndefined();

		const failed = translator().turn;
		failed.event(permission());
		failed.event({ type: 'error', message: 'boom' });
		expect(failed.isPending('call-1')).toBe(false);
		expect(failed.confirm('call-1', undefined, true)).toBeUndefined();
	});

	it('ends a failed turn with chat/error', () => {
		const { turn, actions } = translator();
		turn.event({ type: 'error', message: 'boom' });
		turn.end();

		expect(types(actions)).toEqual(['chat/error']);
		expect(actions[0]).toMatchObject({ turnId: 't1', part: { kind: 'error', error: { message: 'boom' } } });
	});
});

describe('AHP terminals and edits', () => {
	const SESSION = 'ahp-session:/s';
	const CHAT = 'ahp-chat:/c1';

	async function wired(): Promise<{ turn: TurnTranslator; actions: Array<Record<string, any>>; channels: ChannelStore; contents: Record<string, string> }> {
		const channels = new ChannelStore(await loadReducers());
		const contents: Record<string, string> = {};
		const sessions = { sessionOf: () => SESSION, addTerminal: () => undefined, persist: () => undefined, storeContent: (_session: string, text: string) => { const uri = `ahp-hub-content:/s/${Object.keys(contents).length}`; contents[uri] = text; return uri; } };
		const actions: Array<Record<string, any>> = [];
		const turn = new TurnTranslator(CHAT, 't1', action => { actions.push(action as unknown as Record<string, any>); }, {
			reply: () => undefined, terminals: new TerminalRecorder(channels, sessions), edits: new EditRecorder(sessions),
		});
		return { turn, actions, channels, contents };
	}

	const shell = (command: string): RunEventWire => update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Run it', kind: 'execute', rawInput: { command } });
	const finished = (output: string): RunEventWire => update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: output } }] });

	it('runs a shell command as a terminal', async () => {
		const { turn, actions, channels } = await wired();
		turn.event(shell('ls'));

		const terminal = 'ahp-terminal:/c1/x';
		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady', 'chat/toolCallContentChanged']);
		expect(actions[2].content).toEqual([{ type: 'terminal', resource: terminal, title: 'ls', isPty: false }]);
		expect(channels.state(terminal)).toEqual({
			title: 'ls', content: [], lifecycle: { status: 'running' }, isPty: false,
			claim: { kind: 'session', session: SESSION, chat: CHAT, turnId: 't1', toolCallId: 'x' },
		});

		turn.event(finished('a\nb'));
		expect(channels.state(terminal)).toMatchObject({ content: [{ type: 'unclassified', value: 'a\r\nb' }], lifecycle: { status: 'exited' } });
		expect(actions.at(-1)?.result.content).toEqual([
			{ type: 'text', text: 'a\nb' },
			{ type: 'terminal', resource: terminal, title: 'ls', isPty: false, result: { preview: 'a\nb' } },
		]);
	});

	it('names the terminal after the title when the input has no command', async () => {
		const { turn, actions } = await wired();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'npm test', kind: 'execute' }));

		expect(actions[2].content[0].title).toBe('npm test');
	});

	it('shows the command of a shell call whose input arrives late', async () => {
		const { turn, actions } = await wired();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Run it', kind: 'execute', rawInput: {} }));
		const before = actions.length;
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', rawInput: { command: 'echo hi' } }));

		const inputs = actions.slice(before).filter(action => action.type === 'chat/toolCallReady').map(action => action.toolInput);
		expect(inputs).toEqual([JSON.stringify({ command: 'echo hi' })]);
		expect(actions.slice(before).some(action => action.toolInput === '{}')).toBe(false);

		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', rawInput: { command: 'echo hi' } }));
		expect(actions.filter(action => action.type === 'chat/toolCallReady')).toHaveLength(2);
	});

	it('strips a fenced output', async () => {
		const { turn, actions, channels } = await wired();
		turn.event(shell('ls'));
		turn.event(finished('```sh\none\ntwo\n```'));

		expect(channels.state('ahp-terminal:/c1/x')).toMatchObject({ content: [{ value: 'one\r\ntwo' }] });
		expect(actions.at(-1)?.result.content[1].result.preview).toBe('one\ntwo');
	});

	it('adds file edits to the completed tool call', async () => {
		const { turn, actions, contents } = await wired();
		const file = path.join(os.tmpdir(), 'a.txt');
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'e', title: 'Edit a.txt', kind: 'edit' }));
		turn.event({ type: 'edit', edit: { toolCallId: 'e', path: file, before: 'a\nb\n', after: 'a\nB\nc\n' } });
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed' }));

		const [edit] = actions[actions.length - 1].result.content;
		expect(edit).toMatchObject({ type: 'fileEdit', diff: { added: 2, removed: 1 } });
		expect(edit.before.uri).toBe(pathToFileURL(file).href);
		expect(edit.after.uri).toBe(pathToFileURL(file).href);
		expect(contents[edit.before.content.uri]).toBe('a\nb\n');
		expect(contents[edit.after.content.uri]).toBe('a\nB\nc\n');
		expect(edit.before.content.uri).toMatch(/^ahp-hub-content:\/s\/\d+$/);
	});

	it('lets go of the edits of a call that never completed', async () => {
		const sessions = { sessionOf: () => SESSION, addTerminal: () => undefined, persist: () => undefined, storeContent: () => undefined };
		const edits = new EditRecorder(sessions);
		const context = { chat: CHAT, turnId: 't1', apply: () => undefined };
		edits.record({ toolCallId: 'e', path: path.join(os.tmpdir(), 'a.txt'), before: 'a\n', after: 'b\n' }, context);
		edits.release(CHAT);

		expect(edits.contentFor('e', context)).toEqual([]);
	});

	it('marks a created file without before', async () => {
		const { turn, actions } = await wired();
		const file = path.join(os.tmpdir(), 'new.txt');
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'e', title: 'Write', kind: 'edit' }));
		turn.event({ type: 'edit', edit: { toolCallId: 'e', path: file, before: null, after: 'x\ny\n' } });
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed' }));

		const [edit] = actions[actions.length - 1].result.content;
		expect('before' in edit).toBe(false);
		expect(edit.diff).toEqual({ added: 2, removed: 0 });
	});

	it('marks a deleted file without after', async () => {
		const { turn, actions } = await wired();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'e', title: 'Delete', kind: 'edit' }));
		turn.event({ type: 'edit', edit: { toolCallId: 'e', path: path.join(os.tmpdir(), 'gone.txt'), before: 'x\n', after: null } });
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed' }));

		const [edit] = actions[actions.length - 1].result.content;
		expect('after' in edit).toBe(false);
		expect(edit.diff).toEqual({ added: 0, removed: 1 });
	});
});

describe('AHP client tool calls', () => {
	const CLIENT_CALL = { kind: 'client_tool_call', id: 'r1', name: 'read_thing', input: { a: 1 } } as const;

	function clientTurn(): { turn: TurnTranslator; actions: Array<Record<string, any>> } {
		const actions: Array<Record<string, any>> = [];
		const turn = new TurnTranslator('ahp-chat:/c', 't1', action => { actions.push(action as unknown as Record<string, any>); }, { reply: () => undefined, clientOf: () => 'c1' });
		return { turn, actions };
	}

	it('starts a labelled call with the client as contributor and readies it when the request comes', () => {
		const { turn, actions } = clientTurn();
		turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'Run read_thing', kind: 'other' } });
		expect(types(actions)).toEqual(['chat/toolCallStart']);
		expect(actions[0]).toMatchObject({ toolCallId: 'hub-1', contributor: { kind: 'client', clientId: 'c1' } });

		turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call_update', toolCallId: 'hub-1', status: 'completed' } });
		expect(types(actions)).toEqual(['chat/toolCallStart']);

		turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });
		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady']);
		expect(actions[1]).toMatchObject({ toolCallId: 'hub-1', confirmed: 'not-needed', toolInput: '{"a":1}' });
		expect(turn.isClientPending('hub-1')).toBe(true);
	});

	it('names a labelled call by the client tool it runs, not by the agent name of it', () => {
		const { turn, actions } = clientTurn();
		turn.event({ type: 'update', clientTool: 'read_thing', toolName: 'mcp__hub__read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'mcp__hub__read_thing', kind: 'other' } });

		expect(actions[0]).toMatchObject({ type: 'chat/toolCallStart', toolName: 'read_thing', displayName: 'mcp__hub__read_thing' });
	});

	it('answers a second request for a call that already waits for its client with an error result', () => {
		const replies: unknown[] = [];
		const turn = new TurnTranslator('ahp-chat:/c', 't1', () => undefined, { reply: (_run, reply) => { replies.push(reply); }, clientOf: () => 'c1' });
		turn.runId = 'run-1';
		turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'Run read_thing', kind: 'other' } });
		turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });
		turn.event({ type: 'request', request: { ...CLIENT_CALL, id: 'r2', toolCallId: 'hub-1' } });

		expect(replies).toEqual([{ id: 'r2', toolResult: { content: [], isError: true } }]);
		expect(turn.isClientPending('hub-1')).toBe(true);
	});

	it('starts a call of its own when the agent showed none', () => {
		const { turn, actions } = clientTurn();
		turn.event({ type: 'request', request: CLIENT_CALL });

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady']);
		expect(actions[0]).toMatchObject({ toolCallId: 'client-r1', contributor: { kind: 'client', clientId: 'c1' } });
		expect(turn.isClientPending('client-r1')).toBe(true);
	});

	it('leaves the call to the client and replies with its result', () => {
		const { turn, actions } = clientTurn();
		turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'Run read_thing', kind: 'other' } });
		turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });
		const before = actions.length;
		turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call_update', toolCallId: 'hub-1', status: 'completed' } });
		expect(actions).toHaveLength(before);

		const result = { success: true, pastTenseMessage: 'Read', content: [{ type: 'text', text: '42' }, { type: 'embeddedResource', data: 'x', contentType: 'a/b' }] };
		expect(turn.clientResult('hub-1', result as never)).toEqual({ id: 'r1', toolResult: { content: [{ type: 'text', text: '42' }], isError: false } });
		expect(turn.isClientPending('hub-1')).toBe(false);
		expect(turn.clientResult('hub-1', result as never)).toBeUndefined();
	});

	describe('through the chat reducer', () => {
		const RESULT = { success: true, pastTenseMessage: 'Read', content: [{ type: 'text', text: '42' }] };
		const REPLY = { id: 'r1', toolResult: { content: [{ type: 'text', text: '42' }], isError: false } };

		async function reduced() {
			const { chat: reduce } = await loadReducers();
			let state = { resource: 'ahp-chat:/c', title: 'c', status: 1, turns: [] } as unknown as ChatState;
			const replies: unknown[] = [];
			const send = (action: Record<string, unknown>): void => { state = reduce(state, action as never); };
			send({ type: 'chat/turnStarted', turnId: 't1', startedAt: 1, message: { text: 'hi' } });
			const turn = new TurnTranslator('ahp-chat:/c', 't1', action => send(action as unknown as Record<string, unknown>), {
				reply: (_run, reply) => { replies.push(reply); }, clientOf: () => 'c1',
			});
			turn.runId = 'run-1';
			const calls = (): Array<Record<string, any>> => (state as any).activeTurn.responseParts.filter((part: any) => part.kind === 'toolCall').map((part: any) => part.toolCall);
			const complete = (toolCallId: string): void => {
				expect(turn.isClientPending(toolCallId)).toBe(true);
				send({ type: 'chat/toolCallComplete', turnId: 't1', toolCallId, result: RESULT });
				const reply = turn.clientResult(toolCallId, RESULT as never);
				if (reply) {
					replies.push(reply);
				}
			};
			return { turn, send, replies, calls, complete };
		}

		const permissionFor = (toolCallId: string): RunEventWire =>
			({ type: 'request', request: { kind: 'permission', id: 'p1', title: 'Run it', permissionKind: 'other', toolCallId, options: OPTIONS } });
		const unlabelled = (toolCallId: string): RunEventWire =>
			update({ sessionUpdate: 'tool_call', toolCallId, title: 'Run read_thing', kind: 'other', rawInput: {} });

		it('gives the client its own call when a permission request opened the agent call first', async () => {
			const { turn, replies, calls, complete } = await reduced();
			turn.event(permissionFor('hub-1'));
			expect(calls()[0].contributor).toBeUndefined();
			turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });

			const own = calls().find(call => call.toolCallId === 'client-r1');
			expect(own).toMatchObject({ status: 'running', contributor: { kind: 'client', clientId: 'c1' } });
			complete('client-r1');
			expect(replies).toEqual([REPLY]);

			expect(calls().find(call => call.toolCallId === 'hub-1')).toMatchObject({ status: 'pending-confirmation' });
		});

		it('gives the client its own call when an unlabelled update opened the agent call first', async () => {
			const { turn, replies, calls, complete } = await reduced();
			turn.event(unlabelled('hub-1'));
			expect(calls()[0]).toMatchObject({ toolCallId: 'hub-1', status: 'running' });
			turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });

			const own = calls().find(call => call.toolCallId === 'client-r1');
			expect(own).toMatchObject({ status: 'running', contributor: { kind: 'client', clientId: 'c1' } });
			complete('client-r1');
			expect(replies).toEqual([REPLY]);

			turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'hub-1', status: 'completed' }));
			expect(calls().find(call => call.toolCallId === 'hub-1')?.status).toBe('completed');
		});

		it('replies at once with a result the client sent after approval, before the request', async () => {
			const { turn, send, replies, calls, complete } = await reduced();
			turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'Run read_thing', kind: 'other' } });
			turn.event(permissionFor('hub-1'));
			expect(calls()[0]).toMatchObject({ status: 'pending-confirmation', contributor: { kind: 'client', clientId: 'c1' } });
			turn.confirm('hub-1', 'allow', true);
			send({ type: 'chat/toolCallConfirmed', turnId: 't1', toolCallId: 'hub-1', approved: true });
			expect(calls()[0].status).toBe('running');

			complete('hub-1');
			expect(replies).toEqual([]);
			expect(turn.isClientPending('hub-1')).toBe(false);
			const before = calls();
			turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });
			expect(replies).toEqual([REPLY]);
			expect(calls()).toEqual(before);
		});

		it('completes a call the client failed while it streamed, once the request comes', async () => {
			const { turn, send, replies, calls } = await reduced();
			const FAILED = { success: false, pastTenseMessage: 'Failed', error: { message: 'Tool "read_thing" is not available on this client' } };
			turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'Run read_thing', kind: 'other' } });
			expect(calls()[0].status).toBe('streaming');

			expect(turn.isClientPending('hub-1')).toBe(true);
			send({ type: 'chat/toolCallComplete', turnId: 't1', toolCallId: 'hub-1', result: FAILED });
			expect(turn.clientResult('hub-1', FAILED as never)).toBeUndefined();
			expect(calls()[0].status).toBe('streaming');

			turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });
			expect(replies).toEqual([{ id: 'r1', toolResult: { content: [{ type: 'text', text: FAILED.error.message }], isError: true } }]);
			expect(calls()[0]).toMatchObject({ status: 'completed', success: false });
		});

		it('drops a held result when the turn ends before the request', async () => {
			const { turn, send, replies, complete } = await reduced();
			turn.event({ type: 'update', clientTool: 'read_thing', update: { sessionUpdate: 'tool_call', toolCallId: 'hub-1', title: 'Run read_thing', kind: 'other' } });
			turn.event(permissionFor('hub-1'));
			turn.confirm('hub-1', 'allow', true);
			send({ type: 'chat/toolCallConfirmed', turnId: 't1', toolCallId: 'hub-1', approved: true });
			complete('hub-1');
			turn.end();
			turn.event({ type: 'request', request: { ...CLIENT_CALL, toolCallId: 'hub-1' } });
			expect(replies).toEqual([]);
		});
	});
});

describe('AHP subagent chats', () => {
	const PARENT = 'ahp-chat:/p';
	const TASK = { sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'Run task', kind: 'other', rawInput: { name: 'worker', description: 'Says hello', prompt: 'hello' } };
	const taskCall = (fields: Record<string, unknown> = {}): RunEventWire =>
		({ type: 'update', hubTool: 'task', subagent: { name: 'worker' }, update: { ...TASK, ...fields } });
	const fromChild = (event: RunEventWire, toolCallId = 'task-1'): RunEventWire => ({ type: 'child', agentId: 'a1', toolCallId, event });

	function wired() {
		const added: ChatState[] = [];
		const log: Array<{ chat: string; action: Record<string, any> }> = [];
		const states = new Map<string, ChatState>([[PARENT, { resource: PARENT, activeTurn: { id: 't1' }, workingDirectories: ['file:///w'] } as unknown as ChatState]]);
		const hooks: TranslatorHooks = { reply: () => undefined };
		const chats = new ChildChats({
			hooks: () => hooks,
			stateOf: chat => states.get(chat),
			add: (_parent, chat) => { states.set(chat.resource, chat); added.push(chat); },
			apply: (chat, action) => { log.push({ chat, action: action as unknown as Record<string, any> }); },
			summary: () => undefined,
		});
		Object.assign(hooks, chats.hooks);
		const parent = new TurnTranslator(PARENT, 't1', action => { log.push({ chat: PARENT, action: action as unknown as Record<string, any> }); }, hooks);
		const on = (chat: string): Array<Record<string, any>> => log.filter(entry => entry.chat === chat).map(entry => entry.action);
		return { chats, parent, added, on, log };
	}

	it('opens a child chat for a task call and links it from the parent', () => {
		const { parent, added, on } = wired();
		parent.event(taskCall());
		parent.event(fromChild(text('hi')));

		expect(added).toHaveLength(1);
		const [chat] = added;
		expect(chat.resource).toMatch(/^ahp-chat:\/[0-9a-f-]+$/);
		expect(chat).toMatchObject({ title: 'worker', status: 8, origin: { kind: 'tool', chat: PARENT, toolCallId: 'task-1' } });
		const block = { type: 'subagent', resource: chat.resource, title: 'worker', agentName: 'worker', description: 'Says hello' };
		expect(on(PARENT).find(action => action.type === 'chat/toolCallContentChanged')).toMatchObject({ turnId: 't1', toolCallId: 'task-1', content: [block] });

		parent.event(taskCall({ sessionUpdate: 'tool_call_update', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] }));
		const complete = on(PARENT).find(action => action.type === 'chat/toolCallComplete');
		expect(complete?.result.content).toEqual([{ type: 'text', text: 'hi' }, block]);
	});

	it('titles an unnamed subagent', () => {
		const { parent, added } = wired();
		parent.event({ type: 'update', hubTool: 'task', update: { ...TASK, rawInput: { prompt: 'p' } } });
		parent.event(fromChild(text('hi')));

		expect(added[0].title).toBe('Subagent');
	});

	it('routes a child\'s events to its own chat', () => {
		const { parent, added, on } = wired();
		parent.event(taskCall());
		parent.event(fromChild(text('hi')));
		parent.event(fromChild({ type: 'end', stopReason: 'end_turn' }));
		parent.event({ type: 'update', hubTool: 'write_agent', update: { sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'Run write_agent', kind: 'other', rawInput: { agent_id: 'a1', message: 'again' } } });
		parent.event(fromChild(text('more')));

		const chat = added[0].resource;
		expect(on(chat).map(action => action.type)).toEqual([
			'chat/turnStarted', 'chat/responsePart', 'chat/delta', 'chat/turnComplete',
			'chat/turnStarted', 'chat/responsePart', 'chat/delta',
		]);
		const [first, , , , second] = on(chat);
		expect(first.message).toEqual({ text: 'hello', origin: { kind: 'tool' } });
		expect(second.message).toEqual({ text: 'again', origin: { kind: 'tool' } });
		expect(second.turnId).not.toBe(first.turnId);
		expect(on(chat)[2]).toMatchObject({ content: 'hi', turnId: first.turnId });
		expect(on(PARENT).some(action => action.type === 'chat/delta')).toBe(false);
		expect(added).toHaveLength(1);
	});

	it('answers a child\'s permission on the child run', () => {
		const { chats, parent, added } = wired();
		parent.event(taskCall());
		parent.event(fromChild(permission()));

		const child = chats.translatorFor(added[0].resource);
		expect(child?.runId).toBe('a1');
		expect(child?.isPending('call-1')).toBe(true);
		expect(parent.isPending('call-1')).toBe(false);
		expect(child?.confirm('call-1', 'allow', true)).toEqual({ id: 'req-1', permission: { optionId: 'allow' } });
	});

	it('routes native subagent tool calls to a child chat', () => {
		const { chats, parent, added, on } = wired();
		const agent = { sessionUpdate: 'tool_call', toolCallId: 'agent-1', title: 'Agent', kind: 'other', rawInput: { description: 'Look around', prompt: 'look' } };
		parent.event({ type: 'update', subagent: { name: 'explorer' }, update: agent });
		parent.event({ type: 'update', parentToolCallId: 'agent-1', update: { sessionUpdate: 'tool_call', toolCallId: 'inner-1', title: 'Read a', kind: 'read' } });

		const chat = added[0].resource;
		expect(added[0]).toMatchObject({ title: 'explorer', origin: { kind: 'tool', chat: PARENT, toolCallId: 'agent-1' } });
		expect(on(chat).map(action => action.type)).toEqual(['chat/turnStarted', 'chat/toolCallStart', 'chat/toolCallReady']);
		expect(on(chat)[0].message).toEqual({ text: 'look', origin: { kind: 'tool' } });
		expect(on(PARENT).filter(action => action.type === 'chat/toolCallStart').map(action => action.toolCallId)).toEqual(['agent-1']);
		expect(on(PARENT).find(action => action.type === 'chat/toolCallContentChanged')?.content).toEqual([
			{ type: 'subagent', resource: chat, title: 'explorer', agentName: 'explorer', description: 'Look around' },
		]);

		parent.event({ type: 'update', subagent: { name: 'explorer' }, update: { sessionUpdate: 'tool_call_update', toolCallId: 'agent-1', status: 'completed' } });
		expect(on(chat).at(-1)?.type).toBe('chat/turnComplete');
		expect(chats.translatorFor(chat)).toBeUndefined();
	});

	it('ends the child turns still open when the parent turn is over', () => {
		const { chats, parent, added, on } = wired();
		parent.event(taskCall());
		parent.event(fromChild(text('hi')));
		chats.release(PARENT);

		expect(on(added[0].resource).at(-1)?.type).toBe('chat/turnComplete');
		expect(chats.translatorFor(added[0].resource)).toBeUndefined();
	});
});

describe('AHP subagent chats through the reducers', () => {
	const SESSION = 'ahp-session:/s';
	const PARENT = 'ahp-chat:/p';
	const IN_PROGRESS = 8;
	const TASK = { sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'Run task', kind: 'other', rawInput: { name: 'worker', description: 'Says hello', prompt: 'hello' } };
	const taskCall = (fields: Record<string, unknown> = {}): RunEventWire =>
		({ type: 'update', hubTool: 'task', subagent: { name: 'worker' }, update: { ...TASK, ...fields } });
	const fromChild = (event: RunEventWire): RunEventWire => ({ type: 'child', agentId: 'a1', toolCallId: 'task-1', event });
	const agentCall: RunEventWire = { type: 'update', subagent: { name: 'explorer' }, update: { sessionUpdate: 'tool_call', toolCallId: 'agent-1', title: 'Agent', kind: 'other', rawInput: { description: 'Look around', prompt: 'look' } } };
	const inner: RunEventWire = { type: 'update', parentToolCallId: 'agent-1', update: { sessionUpdate: 'tool_call', toolCallId: 'inner-1', title: 'Write a', kind: 'edit' } };
	const innerPermission: RunEventWire = { type: 'request', request: { kind: 'permission', id: 'req-1', title: 'Write a', permissionKind: 'edit', toolCallId: 'inner-1', options: OPTIONS } };

	async function reduced(model?: string) {
		const channels = new ChannelStore(await loadReducers());
		channels.create(SESSION, 'session', { resource: SESSION, title: 's', status: 1, chats: [{ resource: PARENT, title: 'p', status: 1 }] });
		channels.create(PARENT, 'chat', { resource: PARENT, title: 'p', status: 1, turns: [], workingDirectories: ['file:///w'] });
		channels.apply(PARENT, { type: 'chat/turnStarted', turnId: 't1', startedAt: 1, message: { text: 'hi' } } as never);
		const hooks: TranslatorHooks = { reply: () => undefined };
		const chats = new ChildChats({
			hooks: () => hooks,
			stateOf: chat => channels.state<ChatState>(chat),
			add: (_parent, chat) => {
				channels.create(chat.resource, 'chat', chat);
				const { resource, title, status, modifiedAt, origin, interactivity } = chat as unknown as Record<string, unknown>;
				channels.apply(SESSION, { type: 'session/chatAdded', summary: { resource, title, status, modifiedAt, origin, interactivity } } as never);
			},
			apply: (chat, action) => { channels.apply(chat, action); },
			summary: (chat, changes) => { channels.apply(SESSION, { type: 'session/chatUpdated', chat, changes } as never); },
		});
		Object.assign(hooks, chats.hooks);
		const parent = new TurnTranslator(PARENT, 't1', action => { channels.apply(PARENT, action); }, hooks, model);
		parent.runId = 'run-1';
		const state = (chat: string): any => channels.state(chat);
		const calls = (chat: string): Array<Record<string, any>> =>
			((state(chat).activeTurn ?? state(chat).turns.at(-1)).responseParts as any[]).filter(part => part.kind === 'toolCall').map(part => part.toolCall);
		const summaries = (): Array<Record<string, any>> => state(SESSION).chats;
		return { chats, parent, channels, state, calls, summaries };
	}

	it('keeps a native subagent\'s permission on its own chat and answers it on the parent run', async () => {
		const { chats, parent, calls, summaries } = await reduced();
		parent.event(agentCall);
		parent.event(inner);
		parent.event(innerPermission);

		const chat = summaries()[1].resource;
		expect(calls(PARENT).map(call => call.toolCallId)).toEqual(['agent-1']);
		const pending = calls(chat).find(call => call.toolCallId === 'inner-1');
		expect(pending).toMatchObject({ status: 'pending-confirmation', confirmationTitle: 'Write a' });
		expect(parent.isPending('inner-1')).toBe(false);
		const child = chats.translatorFor(chat);
		expect(child?.runId).toBe('run-1');
		expect(child?.confirm('inner-1', 'allow', true)).toEqual({ id: 'req-1', permission: { optionId: 'allow' } });
	});

	it('starts the native child turn with its first output, once the call has said what the subagent runs', async () => {
		const { channels, parent, summaries } = await reduced('claude/opus');
		parent.event({ type: 'update', subagent: {}, update: { sessionUpdate: 'tool_call', toolCallId: 'agent-1', title: 'Task', kind: 'think' } });
		const child = summaries()[1].resource;
		expect(channels.state<ChatState>(child)?.activeTurn).toBeUndefined();
		expect(summaries()[1].status).toBe(IN_PROGRESS);

		parent.event({ type: 'update', subagent: { name: 'Greet', model: 'haiku', reasoningEffort: 'high' }, update: { sessionUpdate: 'tool_call_update', toolCallId: 'agent-1', rawInput: { description: 'Greet', prompt: 'Say hi', model: 'haiku', effort: 'high' } } });
		parent.event({ type: 'update', parentToolCallId: 'agent-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } });
		expect(channels.state<ChatState>(child)?.activeTurn?.message).toEqual({ text: 'Say hi', origin: { kind: 'tool' }, model: { id: 'claude/haiku', config: { thinkingLevel: 'high' } } });
	});

	it('gives a native child that ends before it speaks its one turn', async () => {
		const { parent, state, summaries } = await reduced();
		parent.event(agentCall);
		parent.event({ type: 'update', subagent: { name: 'explorer' }, update: { sessionUpdate: 'tool_call_update', toolCallId: 'agent-1', status: 'completed' } });
		const child = state(summaries()[1].resource);
		expect(child.turns).toHaveLength(1);
		expect(child.turns[0]).toMatchObject({ state: 'complete', message: { text: 'look' } });
	});

	it('renders the unified Codex lifecycle as a linked child instead of losing its events', async () => {
		const { channels, parent, summaries, calls } = await reduced('codex/gpt-6.1-terra');
		const router = new NativeSessionUpdates();
		const feed = (sessionId: string, fields: Record<string, unknown>) => {
			for (const { update } of router.route({ sessionId, update: fields })) {
				parent.event({ type: 'update', update, ...(update.subagent ? { subagent: update.subagent as { name: string } } : {}), ...(typeof update.parentToolCallId === 'string' ? { parentToolCallId: update.parentToolCallId } : {}) });
			}
		};
		feed('root', { sessionUpdate: 'subagent_update', sessionId: 'child', title: 'Terra', description: 'Check the repo', capabilities: {} });
		const child = summaries()[1].resource;
		expect(calls(PARENT)[0].content).toContainEqual(expect.objectContaining({ type: 'subagent', resource: child }));
		feed('child', { sessionUpdate: 'config_option_update', configOptions: [
			{ id: 'model', category: 'model', type: 'select', currentValue: 'gpt-6.1-sol', options: [] },
			{ id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [] },
		] });
		expect(channels.state<ChatState>(child)?.activeTurn).toBeUndefined();
		feed('child', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } });
		expect(channels.state<ChatState>(child)?.activeTurn?.message).toEqual({ text: 'Check the repo', origin: { kind: 'tool' }, model: { id: 'codex/gpt-6.1-sol', config: { thinkingLevel: 'high' } } });
		feed('root', { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'idle', stopReason: 'end_turn' } });
		expect(calls(PARENT)[0].status).toBe('completed');
		expect(channels.state<ChatState>(child)?.activeTurn).toBeUndefined();
		expect(JSON.stringify(channels.state<ChatState>(child)?.turns)).toContain('OK');
	});

	it('records the hub child model and effort on its turn and attributes its usage', async () => {
		const { channels, parent, summaries } = await reduced();
		parent.event(taskCall({ rawInput: { name: 'worker', description: 'Says hello', prompt: 'hello', model: 'codex/terra', reasoning_effort: 'high' } }));
		parent.event(fromChild(text('hi')));
		parent.event(fromChild(update({ sessionUpdate: 'usage_update', used: 12, size: 100 })));
		const child = channels.state<ChatState>(summaries()[1].resource)?.activeTurn;
		expect(child?.message.model).toEqual({ id: 'codex/terra', config: { thinkingLevel: 'high' } });
		expect(child?.usage).toMatchObject({ model: 'codex/terra', inputTokens: 12 });
	});

	it('makes a card for a call that learns it started a subagent only when it completes', async () => {
		const { channels, parent, calls, summaries } = await reduced('google/gemini-4-hydrogen');
		parent.event({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'inv-1', title: 'Run invoke_subagent', kind: 'other', status: 'in_progress' } });
		parent.event({ type: 'update', subagent: { name: 'Pinger', task: 'Say PONG' }, update: { sessionUpdate: 'tool_call_update', toolCallId: 'inv-1' } });
		const child = summaries()[1].resource;
		parent.event({ type: 'update', parentToolCallId: 'inv-1', update: { sessionUpdate: 'config_option_update', configOptions: [
			{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-hydrogen', options: [] },
			{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [] },
		] } });
		parent.event({ type: 'update', parentToolCallId: 'inv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } } });
		expect(channels.state<ChatState>(child)?.activeTurn?.message).toEqual({ text: 'Say PONG', origin: { kind: 'tool' }, model: { id: 'google/gemini-4-hydrogen', config: { thinkingLevel: 'high' } } });
		expect(calls(PARENT)[0].content).toContainEqual(expect.objectContaining({ type: 'subagent', resource: child }));
	});

	it('does not report a failed native child as a successful turn', async () => {
		const { parent, state, summaries } = await reduced();
		parent.event(agentCall);
		parent.event({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'agent-1', status: 'failed' } });
		const child = state(summaries()[1].resource);
		expect(child.turns[0].state).toBe('error');
	});

	it('routes nested native output into the nested chat without creating a duplicate', async () => {
		const { channels, parent } = await reduced();
		parent.event(agentCall);
		parent.event({ type: 'update', parentToolCallId: 'agent-1', subagent: { name: 'nested' }, update: { sessionUpdate: 'tool_call', toolCallId: 'nested', title: 'Nested', kind: 'other' } });
		parent.event({ type: 'update', parentToolCallId: 'nested', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'nested answer' } } });
		const chats = channels.state<{ chats: Array<{ resource: string }> }>(SESSION)?.chats ?? [];
		expect(chats).toHaveLength(3);
		const turn = channels.state<ChatState>(chats[2].resource)?.activeTurn;
		expect(turn?.responseParts).toContainEqual(expect.objectContaining({ kind: 'markdown', content: 'nested answer' }));
	});

	it('makes child chats read-only', async () => {
		const { chats, parent, state, summaries } = await reduced();
		parent.event(agentCall);
		const [, child] = summaries();

		expect(child.interactivity).toBe('read-only');
		expect(state(child.resource).interactivity).toBe('read-only');
		expect(chats.owns(child.resource)).toBe(true);
		expect(chats.owns(PARENT)).toBe(false);
		expect(chats.isNative(child.resource)).toBe(true);
	});

	it('moves a child chat\'s summary status with its turns', async () => {
		const { parent, state, summaries } = await reduced();
		parent.event(taskCall());
		const chat = summaries()[1].resource;
		expect(summaries()[1].status).toBe(IN_PROGRESS);

		parent.event(fromChild(text('hi')));
		expect(summaries()[1].status).toBe(state(chat).status);
		parent.event(fromChild({ type: 'end', stopReason: 'end_turn' }));

		expect(state(chat).status).not.toBe(IN_PROGRESS);
		expect(summaries()[1].status).toBe(state(chat).status);
		expect(summaries()[1].status).not.toBe(IN_PROGRESS);
	});

	it('drops what a cancelled hub child says until a follow-up starts its next turn', async () => {
		const { chats, parent, channels, state, summaries } = await reduced();
		parent.event(taskCall());
		parent.event(fromChild(text('hi')));
		const chat = summaries()[1].resource;
		const turnId = chats.translatorFor(chat)?.turnId as string;
		parent.event({ type: 'update', hubTool: 'write_agent', update: { sessionUpdate: 'tool_call', toolCallId: 'old', title: 'Run write_agent', kind: 'other', rawInput: { agent_id: 'a1', message: 'before cancel' } } });
		chats.cancelled(chat);
		channels.apply(chat, { type: 'chat/turnCancelled', turnId, duration: 0 } as never);

		parent.event(fromChild(text('late')));
		parent.event(fromChild({ type: 'end', stopReason: 'end_turn' }));
		expect(state(chat).activeTurn).toBeUndefined();
		expect(state(chat).turns).toHaveLength(1);
		expect(chats.translatorFor(chat)).toBeUndefined();

		parent.event({ type: 'update', hubTool: 'write_agent', update: { sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'Run write_agent', kind: 'other', rawInput: { agent_id: 'a1', message: 'again' } } });
		parent.event(fromChild(text('more')));
		expect(state(chat).turns).toHaveLength(1);
		expect(state(chat).activeTurn.message.text).toBe('again');
	});

	it('links a background task before its child says anything', async () => {
		const { parent, calls, summaries } = await reduced();
		parent.event(taskCall());
		parent.event(taskCall({ sessionUpdate: 'tool_call_update', status: 'completed' }));

		expect(summaries()).toHaveLength(2);
		const [call] = calls(PARENT);
		expect(call.content).toContainEqual({ type: 'subagent', resource: summaries()[1].resource, title: 'worker', agentName: 'worker', description: 'Says hello' });
	});

	it('keeps the link when a running update brings content', async () => {
		const { parent, calls, summaries } = await reduced();
		parent.event(taskCall());
		parent.event(taskCall({ sessionUpdate: 'tool_call_update', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'working' } }] }));

		const [call] = calls(PARENT);
		expect(call.content).toEqual([{ type: 'text', text: 'working' }, { type: 'subagent', resource: summaries()[1].resource, title: 'worker', agentName: 'worker', description: 'Says hello' }]);
	});
});

describe('AHP prompt', () => {
	it('turns a message and its attachments into content blocks', () => {
		const message = {
			text: 'look',
			origin: { kind: 'user' },
			attachments: [
				{ type: 'resource', label: 'a.ts', uri: 'file:///a.ts' },
				{ type: 'embeddedResource', label: 'n.txt', data: Buffer.from('note').toString('base64'), contentType: 'text/plain' },
				{ type: 'embeddedResource', label: 'p.png', data: 'AAAA', contentType: 'image/png' },
				{ type: 'simple', label: 'selection', modelRepresentation: 'lines 3-5 of a.ts' },
				{ type: 'simple', label: 'note' },
				{ type: 'annotations', label: 'x', resource: 'ahp-annotations:/1' },
			],
		} as unknown as Message;

		expect(promptOf(message)).toEqual([
			{ type: 'text', text: 'look' },
			{ type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' },
			{ type: 'resource', resource: { uri: 'n.txt', text: 'note', mimeType: 'text/plain' } },
			{ type: 'image', data: 'AAAA', mimeType: 'image/png' },
			{ type: 'text', text: 'lines 3-5 of a.ts' },
			{ type: 'text', text: 'note' },
		]);
	});
});
