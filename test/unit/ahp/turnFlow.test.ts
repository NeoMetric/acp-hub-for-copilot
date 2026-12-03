/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROOT, type ChatState, type SessionState, type StateAction } from '../../../src/hosts/ahp/protocol';
import { AhpSessionStore } from '../../../src/hosts/ahp/sessionStore';
import { TurnFlow } from '../../../src/hosts/ahp/turnFlow';
import { TurnTranslator } from '../../../src/hosts/ahp/turns';
import { closeServers, mockAdapter, start, type RunningServer } from '../engine/serverHarness';
import { connect, type AhpClient } from './ahpClient';

const clients: AhpClient[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.close()));
	await closeServers();
});

const MODELS = [{ id: 'mock/mock-1', agent: 'mock', name: 'Mock 1' }];

const started = (mode?: string): Promise<RunningServer> =>
	start([{ adapter: mockAdapter(mode ? { env: { MOCK_ACP_MODE: mode } } : {}) }], { token: 't', models: MODELS });

async function open(server: RunningServer, clientId = 'c1'): Promise<AhpClient> {
	const client = await connect(server.ahpUrl, 't');
	clients.push(client);
	await client.call('initialize', { channel: ROOT, protocolVersions: ['1.1.0'], clientId, initialSubscriptions: [] });
	return client;
}

/** Creates a session in the server's folder and subscribes the client to its chat. */
async function chatIn(server: RunningServer, client: AhpClient, resource = 'ahp-session:/s1'): Promise<string> {
	await client.call('createSession', { channel: resource, provider: 'hub', workingDirectories: [pathToFileURL(server.root).href] });
	const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: resource });
	const chat = snapshot.state.defaultChat as string;
	await client.call('subscribe', { channel: chat });
	return chat;
}

/** New sessions start in Allow all; this sets the session to Manual so a permission is asked. */
async function setManual(client: AhpClient): Promise<void> {
	client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { approval: 'manual' } } as unknown as StateAction);
	await client.waitFor(actions => actions.some(({ action }) => action.type === 'session/configChanged'));
}

const chatState = (server: RunningServer, chat: string): ChatState => server.ahp.channels.state<ChatState>(chat) as ChatState;

let turnCount = 0;

function ask(client: AhpClient, chat: string, text: string, turnId = `t${++turnCount}`): string {
	client.dispatch(chat, { type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message: { text, origin: { kind: 'user' } } } as unknown as StateAction);
	return turnId;
}

const has = (type: string, turnId?: string) => (actions: ReadonlyArray<{ action: StateAction }>): boolean =>
	actions.some(({ action }) => action.type === type && (turnId === undefined || (action as unknown as { turnId: string }).turnId === turnId));

const types = (client: AhpClient): string[] => client.actions().map(({ action }) => action.type);

function textOf(turn: { responseParts: Array<{ kind: string; content?: unknown }> }): string {
	return turn.responseParts.filter(part => part.kind === 'markdown').map(part => String(part.content)).join('');
}

const cancel = (client: AhpClient, chat: string, turnId: string): void =>
	client.dispatch(chat, { type: 'chat/turnCancelled', turnId, duration: 0 } as unknown as StateAction);

describe('AHP turns through the engine', () => {
	it('renders Codex native sessions as linked subagent calls rather than root text', async () => {
		const server = await start([{ adapter: mockAdapter({ id: 'codex' }), native: true }], { token: 't', models: [{ id: 'codex/mock-1', agent: 'codex', name: 'Mock' }] });
		const client = await open(server);
		const chat = await chatIn(server, client);
		const steps = [
			{ sessionUpdate: '_subagent_update', subagentSessionId: 'child', name: 'worker', task: 'Say hello' },
			{ notification: { sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child answer' } } } },
			{ sessionUpdate: '_subagent_update', subagentSessionId: 'child', state: 'completed' },
		];
		const turnId = ask(client, chat, `emit:${JSON.stringify(steps)}`);
		await client.waitFor(has('chat/turnComplete', turnId));
		const child = server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats[1].resource as string;
		expect(textOf(chatState(server, child).turns[0] as never)).toBe('child answer');
		expect(textOf(chatState(server, chat).turns[0] as never)).toBe('done');
		const part = chatState(server, chat).turns[0].responseParts.find(part => part.kind === 'toolCall');
		expect(part).toMatchObject({ toolCall: { toolCallId: 'native-subagent:child', status: 'completed', content: [{ type: 'subagent', resource: child, title: 'worker' }] } });
	});

	it('links a structured Codex MCP task to its actual spawning tool call', async () => {
		const server = await start([{ adapter: mockAdapter({ id: 'codex' }), native: true }], { token: 't', models: [{ id: 'codex/mock-1', agent: 'codex', name: 'Mock' }] });
		const client = await open(server);
		const chat = await chatIn(server, client);
		const task = { name: 'worker', description: 'Says hello', prompt: 'turn', mode: 'sync' };
		const turnId = ask(client, chat, `emit:${JSON.stringify([{ call: { name: 'task', arguments: task, structured: true } }])}`);
		await client.waitFor(has('chat/turnComplete', turnId));
		const children = server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats.slice(1);
		expect(children).toHaveLength(1);
		expect(children?.[0]).toMatchObject({ title: 'worker', origin: { kind: 'tool', chat, toolCallId: 'hub-1' } });
		const part = chatState(server, chat).turns[0].responseParts.find(part => part.kind === 'toolCall');
		expect(part).toMatchObject({ toolCall: { toolCallId: 'hub-1', content: expect.arrayContaining([{ type: 'subagent', resource: children?.[0].resource, title: 'worker', agentName: 'worker', description: 'Says hello' }]) } });
	});
	it('passes the chosen effort on every turn, including a reused run', async () => {
		const server = await started();
		const begin = vi.spyOn(server.runs, 'begin');
		const client = await open(server);
		const chat = await chatIn(server, client);
		for (const effort of ['low', 'high']) {
			const turnId = `effort-${effort}`;
			client.dispatch(chat, { type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message: { text: 'hello', origin: { kind: 'user' }, model: { id: 'mock/mock-1', config: { thinkingLevel: effort } } } } as StateAction);
			await client.waitFor(has('chat/turnComplete', turnId));
			expect(begin.mock.calls.at(-1)?.[1]).toMatchObject({ reasoningEffort: effort });
		}
	});
	it('gives the agent the rules and plugin folders', async () => {
		const seen: Array<{ plugins?: readonly string[]; systemPromptAppend?: string }> = [];
		const adapter = { ...mockAdapter(), sessionParams: (input: { plugins?: readonly string[]; systemPromptAppend?: string }) => { seen.push(input); return {}; } };
		const server = await start([{ adapter }], { token: 't', models: MODELS });
		const client = await open(server);
		client.onRequest('resourceList', params => ({ entries: (params as { uri: string }).uri.endsWith('/rules') ? [{ name: 'one.md', type: 'file' }] : [] }));
		client.onRequest('resourceRead', params => ({ encoding: 'utf-8', data: (params as { uri: string }).uri.endsWith('/rules/one.md') ? 'client rule' : '{}' }));
		await client.call('createSession', { channel: 'ahp-session:/s1', provider: 'hub', workingDirectories: [pathToFileURL(server.root).href], activeClient: { clientId: 'c1', tools: [], customizations: [{ type: 'plugin', id: 'p', uri: 'opaque:/p', name: 'P' }] } });
		const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: 'ahp-session:/s1' });
		const chat = snapshot.state.defaultChat as string;
		await client.call('subscribe', { channel: chat });
		const turn = ask(client, chat, 'hello');
		await client.waitFor(has('chat/turnComplete', turn));
		expect(seen[0].systemPromptAppend).toContain('client rule');
		expect(seen[0].plugins).toHaveLength(1);
		expect(client.actions().some(({ action }) => action.type === 'session/customizationsChanged')).toBe(true);
	});
	it('runs a turn end to end', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const turnId = ask(client, chat, 'hello');
		await client.waitFor(has('chat/turnComplete', turnId));

		const state = chatState(server, chat);
		expect(state.activeTurn).toBeUndefined();
		expect(textOf(state.turns[0] as never)).toBe('hello');
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.title).toBe('hello');
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats.find(summary => summary.resource === chat)?.title).toBe('hello');
		expect(state.title).toBe('hello');
		const run = server.ahp.sessions.runOf(chat);
		expect(run?.runId).toBeTruthy();
		expect(run?.agentSessionId).toBe(server.runs.sessionIdOf(run?.runId as string));
	});

	it('uses the agent-generated session title without letting a child rename the parent', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const steps = [
			{ sessionUpdate: 'session_info_update', title: 'Generated task title' },
			{ sessionUpdate: 'tool_call', toolCallId: 'worker', subagent: { name: 'worker' } },
			{ sessionUpdate: 'session_info_update', title: 'Child title', parentToolCallId: 'worker' },
		];
		const turn = ask(client, chat, `emit:${JSON.stringify(steps)}`);
		await client.waitFor(has('chat/turnComplete', turn));
		const session = server.ahp.channels.state<SessionState>('ahp-session:/s1');
		expect(session?.title).toBe('Generated task title');
		expect(session?.chats.find(summary => summary.resource === chat)?.title).toBe('Generated task title');
		expect(chatState(server, chat).title).toBe('Generated task title');
	});

	it('takes a title the agent sends after the turn has ended', async () => {
		const server = await start([{ adapter: mockAdapter(), native: true }], { token: 't', models: MODELS });
		const client = await open(server);
		const chat = await chatIn(server, client);
		const turn = ask(client, chat, 'title-after:Capital of France');
		await client.waitFor(has('chat/turnComplete', turn));
		await client.waitFor(actions => actions.some(({ action }) => action.type === 'session/chatUpdated' && (action as unknown as { changes: { title?: string } }).changes.title === 'Capital of France'));
		const session = server.ahp.channels.state<SessionState>('ahp-session:/s1');
		expect(session?.title).toBe('Capital of France');
		expect(session?.chats.find(summary => summary.resource === chat)?.title).toBe('Capital of France');
		expect(chatState(server, chat).title).toBe('Capital of France');
		const { snapshot } = await client.call<{ snapshot: { state: ChatState } }>('subscribe', { channel: chat });
		expect(snapshot.state.title).toBe('Capital of France');
	});

	it('asks for permission and resumes after approval', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await setManual(client);
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(has('chat/toolCallReady'));

		const ready = client.actions().find(({ action }) => action.type === 'chat/toolCallReady')?.action as unknown as { toolCallId: string; options: Array<{ id: string }> };
		expect(ready.toolCallId).toBe('call-1');
		expect(ready.options.map(option => option.id)).toEqual(['allow_once', 'reject_once']);
		client.dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId: 'call-1', approved: true, confirmed: 'user-action', selectedOptionId: 'allow_once' } as unknown as StateAction);
		await client.waitFor(has('chat/turnComplete', turnId));

		expect(textOf(chatState(server, chat).turns[0] as never)).toContain('allow_once');
	});

	it('	answers a permission itself in a new session, which starts in Allow all', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(has('chat/turnComplete', turnId));

		expect(textOf(chatState(server, chat).turns[0] as never)).toContain('allow_once');
		expect(types(client)).not.toContain('chat/toolCallReady');
	});

	it('cancels the running turn', async () => {
		const server = await started('slow');
		const client = await open(server);
		const chat = await chatIn(server, client);
		const first = ask(client, chat, 'go');
		await client.waitFor(has('chat/delta', first));
		cancel(client, chat, first);
		await client.waitFor(has('chat/turnCancelled', first));

		// The next turn can start only once the engine has let go of the cancelled one.
		const second = ask(client, chat, 'again');
		await client.waitFor(has('chat/delta', second));
		expect(types(client)).not.toContain('chat/turnComplete');
		expect(chatState(server, chat).turns[0]).toMatchObject({ id: first, state: 'cancelled' });
		cancel(client, chat, second);
		await client.waitFor(has('chat/turnCancelled', second));
	});

	it('rejects a turn while one is running', async () => {
		const server = await started('slow');
		const client = await open(server);
		const chat = await chatIn(server, client);
		const first = ask(client, chat, 'go');
		await client.waitFor(has('chat/delta', first));
		const second = ask(client, chat, 'again');
		await client.waitFor(actions => actions.some(envelope => envelope.rejectionReason !== undefined));

		const rejected = client.actions().find(envelope => envelope.rejectionReason !== undefined);
		expect(rejected?.rejectionReason).toBe('A turn is already running.');
		expect((rejected?.action as unknown as { turnId: string }).turnId).toBe(second);
		expect(chatState(server, chat).activeTurn?.id).toBe(first);
		cancel(client, chat, first);
		await client.waitFor(has('chat/turnCancelled', first));
	});

	it('keeps the turn running when the socket closes', async () => {
		const server = await started('slow');
		const first = await open(server);
		const chat = await chatIn(server, first);
		const turnId = ask(first, chat, 'go');
		await first.waitFor(has('chat/delta', turnId));
		await first.close();

		const second = await open(server, 'c2');
		const { snapshot } = await second.call<{ snapshot: { state: ChatState } }>('subscribe', { channel: chat });
		expect(snapshot.state.activeTurn?.id).toBe(turnId);
		// The slow agent says one thing and waits, so the engine still holding the turn is what shows it is alive.
		const runId = server.ahp.sessions.runOf(chat)?.runId as string;
		expect(() => server.runs.begin(runId, { prompt: [{ type: 'text', text: 'x' }] }, () => undefined, new AbortController().signal)).toThrow(/already running/);
		cancel(second, chat, turnId);
		await second.waitFor(has('chat/turnCancelled', turnId));

		expect(chatState(server, chat).turns[0]).toMatchObject({ id: turnId, state: 'cancelled' });
	});

	it('settles a permission once when two clients answer', async () => {
		const server = await started();
		const one = await open(server, 'c1');
		const chat = await chatIn(server, one);
		await setManual(one);
		const two = await open(server, 'c2');
		await two.call('subscribe', { channel: 'ahp-session:/s1' });
		await two.call('subscribe', { channel: chat });
		const turnId = ask(one, chat, 'permission');
		await Promise.all([one, two].map(client => client.waitFor(has('chat/toolCallReady'))));

		const answer = (approved: boolean): StateAction => (approved
			? { type: 'chat/toolCallConfirmed', turnId, toolCallId: 'call-1', approved: true, confirmed: 'user-action', selectedOptionId: 'allow_once' }
			: { type: 'chat/toolCallConfirmed', turnId, toolCallId: 'call-1', approved: false, reason: 'denied', selectedOptionId: 'reject_once' }) as unknown as StateAction;
		one.dispatch(chat, answer(true));
		await two.waitFor(has('chat/toolCallConfirmed'));
		two.dispatch(chat, answer(false));
		await two.waitFor(has('chat/turnComplete', turnId));
		await two.waitFor(actions => actions.some(envelope => envelope.rejectionReason !== undefined));

		const confirmations = two.actions().filter(({ action }) => action.type === 'chat/toolCallConfirmed');
		expect(confirmations.map(envelope => envelope.rejectionReason === undefined)).toEqual([true, false]);
		expect(textOf(chatState(server, chat).turns[0] as never)).toContain('allow_once');
	});

	it('rejects a confirmation that comes after the turn was cancelled', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await setManual(client);
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(has('chat/toolCallReady'));
		cancel(client, chat, turnId);
		await client.waitFor(has('chat/turnCancelled', turnId));
		client.dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId: 'call-1', approved: true, confirmed: 'user-action', selectedOptionId: 'allow_once' } as unknown as StateAction);
		await client.waitFor(actions => actions.some(envelope => envelope.rejectionReason !== undefined));

		expect(client.actions().find(envelope => envelope.rejectionReason !== undefined)?.rejectionReason).toBe('No confirmation is waiting for this tool call.');
	});

	describe('queued messages', () => {
		const queue = (client: AhpClient, chat: string, id: string): void =>
			client.dispatch(chat, { type: 'chat/pendingMessageSet', kind: 'queued', id, message: { text: 'hello', origin: { kind: 'user' } } } as unknown as StateAction);
		const startedFor = (client: AhpClient, id: string) => client.actions().filter(({ action }) => action.type === 'chat/turnStarted' && (action as unknown as { queuedMessageId?: string }).queuedMessageId === id);
		const noMore = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 300));

		it('starts a queued message at once on an idle chat', async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			queue(client, chat, 'q1');
			await client.waitFor(has('chat/turnComplete'));
			expect(startedFor(client, 'q1')).toHaveLength(1);
			expect(chatState(server, chat).queuedMessages).toBeUndefined();
			expect(chatState(server, chat).turns).toHaveLength(1);
		});

		it('starts a message queued during a turn after that turn completes, once', async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			const first = ask(client, chat, 'late-turn');
			await client.waitFor(has('chat/turnStarted', first));
			queue(client, chat, 'q2');
			await client.waitFor(has('chat/pendingMessageSet'));
			await client.waitFor(actions => actions.filter(({ action }) => action.type === 'chat/turnComplete').length === 2);
			await noMore();
			expect(startedFor(client, 'q2')).toHaveLength(1);
			expect(chatState(server, chat).turns).toHaveLength(2);
			expect(chatState(server, chat).queuedMessages).toBeUndefined();
		});

		it('a cancelled turn starts no queued message', async () => {
			const server = await started('slow');
			const client = await open(server);
			const chat = await chatIn(server, client);
			const first = ask(client, chat, 'go');
			await client.waitFor(has('chat/delta', first));
			queue(client, chat, 'q3');
			await client.waitFor(has('chat/pendingMessageSet'));
			cancel(client, chat, first);
			await client.waitFor(has('chat/turnCancelled', first));
			await noMore();
			expect(startedFor(client, 'q3')).toHaveLength(0);
			expect(chatState(server, chat).queuedMessages?.map(entry => entry.id)).toEqual(['q3']);
		});

		it('a steering message neither starts a turn nor consumes a leftover queued message', async () => {
			const server = await started('slow');
			const client = await open(server);
			const chat = await chatIn(server, client);
			const first = ask(client, chat, 'go');
			await client.waitFor(has('chat/delta', first));
			queue(client, chat, 'q5');
			await client.waitFor(has('chat/pendingMessageSet'));
			cancel(client, chat, first);
			await client.waitFor(has('chat/turnCancelled', first));
			await noMore();
			const before = client.actions().filter(({ action }) => action.type === 'chat/turnStarted').length;
			client.dispatch(chat, { type: 'chat/pendingMessageSet', kind: 'steering', id: 's1', message: { text: 'steer', origin: { kind: 'user' } } } as unknown as StateAction);
			await client.waitFor(actions => actions.filter(({ action }) => action.type === 'chat/pendingMessageSet').length === 2);
			await noMore();
			expect(client.actions().filter(({ action }) => action.type === 'chat/turnStarted')).toHaveLength(before);
			// The protocol's reducer lists a steering message among the pending ones too; the queued entry is still there, untouched.
			expect(chatState(server, chat).queuedMessages?.map(entry => entry.id)).toEqual(['q5', 's1']);
		});

		it('starts the queued message, not a steering entry ahead of it, when a turn completes', async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			const first = ask(client, chat, 'late-turn');
			await client.waitFor(has('chat/turnStarted', first));
			client.dispatch(chat, { type: 'chat/pendingMessageSet', kind: 'steering', id: 's2', message: { text: 'steer me', origin: { kind: 'user' } } } as unknown as StateAction);
			queue(client, chat, 'q6');
			await client.waitFor(actions => actions.filter(({ action }) => action.type === 'chat/pendingMessageSet').length === 2);
			await client.waitFor(actions => actions.filter(({ action }) => action.type === 'chat/turnComplete').length === 2);
			await noMore();
			expect(startedFor(client, 'q6')).toHaveLength(1);
			const turns = client.actions().filter(({ action }) => action.type === 'chat/turnStarted').map(({ action }) => action as unknown as { message: { text: string }; queuedMessageId?: string });
			expect(turns.some(turn => turn.message.text === 'steer me' || turn.queuedMessageId === 's2')).toBe(false);
			expect(chatState(server, chat).queuedMessages?.map(entry => entry.id)).toEqual(['s2']);
		});

		it('a failed turn starts no queued message', async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			const first = ask(client, chat, 'late-forget');
			await client.waitFor(has('chat/turnStarted', first));
			queue(client, chat, 'q4');
			await client.waitFor(has('chat/pendingMessageSet'));
			await vi.waitFor(() => expect(chatState(server, chat).turns[0]?.state).toBe('error'));
			await noMore();
			expect(chatState(server, chat).turns[0].state).not.toBe('complete');
			expect(startedFor(client, 'q4')).toHaveLength(0);
			expect(chatState(server, chat).queuedMessages?.map(entry => entry.id)).toEqual(['q4']);
		});

		it('ignores a queued message on a read-only chat and on a disposed session', async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			const child = 'ahp-chat:/read-only';
			server.ahp.sessions.addChat(chat, { resource: child, title: 'child', status: 8, modifiedAt: new Date().toISOString(), interactivity: 'read-only', origin: { kind: 'tool', chat, toolCallId: 'task' }, turns: [] } as unknown as ChatState);
			expect(() => server.ahp.turns.queue(child, { text: 'hello', origin: { kind: 'agent' } } as never)).not.toThrow();
			await noMore();
			expect(chatState(server, child).turns).toHaveLength(0);
			expect(chatState(server, child).activeTurn).toBeUndefined();

			await client.call('disposeSession', { channel: 'ahp-session:/s1' });
			expect(() => server.ahp.turns.queue(chat, { text: 'hello', origin: { kind: 'agent' } } as never)).not.toThrow();
			expect(server.ahp.turns.startTurn(chat, { text: 'hello', origin: { kind: 'agent' } } as never)).toBeUndefined();
		});

		it('a non-default chat\'s first message does not rename the session', async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			const other = 'ahp-chat:/other';
			server.ahp.sessions.addChat(chat, { resource: other, title: 'New chat', status: 8, modifiedAt: new Date().toISOString(), origin: { kind: 'user' }, turns: [] } as unknown as ChatState);
			const turnId = server.ahp.turns.startTurn(other, { text: 'elsewhere', origin: { kind: 'agent' } } as never);
			expect(turnId).toBeTruthy();
			await vi.waitFor(() => expect(chatState(server, other).turns[0]?.state).toBe('complete'));
			expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.title).not.toBe('elsewhere');
			expect(server.ahp.turns.chatOfRun(server.ahp.sessions.runOf(other)?.runId as string)).toBe(other);
		});
	});

	it('continues in a new run after the run was closed', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const first = ask(client, chat, 'turn');
		await client.waitFor(has('chat/turnComplete', first));
		const before = server.ahp.sessions.runOf(chat)?.runId as string;
		await server.runs.close(before);
		const second = ask(client, chat, 'turn');
		await client.waitFor(has('chat/turnComplete', second));

		const turns = chatState(server, chat).turns;
		expect(textOf(turns[0] as never)).toBe('turn:1');
		expect(textOf(turns[1] as never)).toBe('turn:2');
		expect(turns[1].responseParts.some(part => part.kind === 'systemNotification')).toBe(false);
		expect(server.ahp.sessions.runOf(chat)?.runId).not.toBe(before);
	});

	it('runs a client tool on the client and returns its result', async () => {
		// The agent's tool names carry the hub's prefix only where the registry gives it a template, so this one is claude.
		const server = await start([{ adapter: mockAdapter({ id: 'claude' }) }], { token: 't', models: [{ id: 'claude/mock-1', agent: 'claude', name: 'Mock 1' }] });
		const client = await open(server);
		await client.call('createSession', {
			channel: 'ahp-session:/s1', provider: 'hub', workingDirectories: [pathToFileURL(server.root).href],
			activeClient: { clientId: 'c1', tools: [{ name: 'read_thing', description: 'Reads a thing' }] },
		});
		const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: 'ahp-session:/s1' });
		const chat = snapshot.state.defaultChat as string;
		await client.call('subscribe', { channel: chat });
		const turnId = ask(client, chat, 'emit:[{"call":{"name":"read_thing","arguments":{}}}]');
		await client.waitFor(has('chat/toolCallReady', turnId));

		const ready = client.actions().map(({ action }) => action as unknown as { type: string; toolCallId: string }).filter(action => action.type === 'chat/toolCallReady').at(-1);
		const running = chatState(server, chat).activeTurn?.responseParts.find(part => part.kind === 'toolCall') as unknown as { toolCall: { status: string; toolCallId: string; contributor?: unknown } };
		expect(running.toolCall).toMatchObject({ status: 'running', toolCallId: ready?.toolCallId, contributor: { kind: 'client', clientId: 'c1' } });
		client.dispatch(chat, { type: 'chat/toolCallComplete', turnId, toolCallId: ready?.toolCallId, result: { success: true, pastTenseMessage: 'Read the thing', content: [{ type: 'text', text: '42' }] } } as unknown as StateAction);
		await client.waitFor(has('chat/turnComplete', turnId));

		const call = chatState(server, chat).turns[0].responseParts.find(part => part.kind === 'toolCall') as unknown as { toolCall: { status: string; content: Array<{ text: string }> } };
		expect(call.toolCall).toMatchObject({ status: 'completed', content: [{ text: '42' }] });
		expect(client.actions().filter(({ action, rejectionReason }) => action.type === 'chat/toolCallComplete' && rejectionReason === undefined)).toHaveLength(1);
	});

	it('rejects a client cancel in a native child chat with its reason', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const flow = new TurnFlow(server.ahp.sessions, server.ahp.channels, server.runs, () => undefined);
		flow.install();
		server.ahp.channels.apply(chat, { type: 'chat/turnStarted', turnId: 'parent', startedAt: new Date().toISOString(), message: { text: 'hello' } } as never);
		const parent = new TurnTranslator(chat, 'parent', action => { server.ahp.channels.apply(chat, action); }, flow.translatorHooks);
		parent.event({ type: 'update', subagent: { name: 'worker' }, update: { sessionUpdate: 'tool_call', toolCallId: 'native', title: 'Agent', kind: 'other' } });
		parent.event({ type: 'update', parentToolCallId: 'native', update: { sessionUpdate: 'tool_call', toolCallId: 'inner', title: 'Work', kind: 'other' } });
		const child = server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats[1].resource as string;
		const childTurn = chatState(server, child).activeTurn?.id as string;
		await client.call('subscribe', { channel: child });
		cancel(client, child, childTurn);
		await client.waitFor(actions => actions.some(e => e.action.type === 'chat/turnCancelled'));
		expect(client.actions().find(e => e.action.type === 'chat/turnCancelled')?.rejectionReason).toBe('A subagent that the agent runs itself cannot be stopped from here.');
		expect(chatState(server, child).activeTurn?.id).toBe(childTurn);
		flow.dispose();
	});

	it('runs a turn without a model on the first model', async () => {
		const server = await start(
			[{ adapter: mockAdapter({ id: 'claude' }) }, { adapter: mockAdapter({ id: 'other' }) }],
			{ token: 't', models: [{ id: 'claude/mock-1', agent: 'claude', name: 'Mock 1' }, { id: 'other/mock-1', agent: 'other', name: 'Other 1' }] }
		);
		const create = vi.spyOn(server.runs, 'create');
		const client = await open(server);
		const chat = await chatIn(server, client);
		const turnId = ask(client, chat, 'hello');
		await client.waitFor(has('chat/turnComplete', turnId));

		expect(create.mock.calls[0][0].model).toBe('claude/mock-1');
	});

	it('runs a hub subagent in a child chat', async () => {
		const server = await start(
			[{ adapter: mockAdapter({ id: 'claude' }) }, { adapter: mockAdapter({ id: 'other' }) }],
			{ token: 't', models: [{ id: 'claude/mock-1', agent: 'claude', name: 'Mock 1' }, { id: 'other/mock-1', agent: 'other', name: 'Other 1' }] }
		);
		const client = await open(server);
		await client.call('createSession', { channel: 'ahp-session:/s1', provider: 'hub', workingDirectories: [pathToFileURL(server.root).href] });
		const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: 'ahp-session:/s1' });
		const chat = snapshot.state.defaultChat as string;
		await client.call('subscribe', { channel: chat });
		const task = { name: 'worker', description: 'Says hello', prompt: 'turn', model: 'other/mock-1', mode: 'sync' };
		const turnId = ask(client, chat, `emit:${JSON.stringify([{ call: { name: 'task', arguments: task } }])}`);
		await client.waitFor(has('chat/turnComplete', turnId));
		await client.waitFor(has('session/chatAdded'));

		const added = client.actions().map(({ action }) => action as unknown as { type: string; summary: { resource: string; origin: { kind: string; chat: string; toolCallId: string } } }).find(action => action.type === 'session/chatAdded');
		const child = added?.summary.resource as string;
		expect(added?.summary).toMatchObject({ title: 'worker', origin: { kind: 'tool', chat } });
		const childState = chatState(server, child);
		expect(childState.activeTurn).toBeUndefined();
		expect(childState.turns).toHaveLength(1);
		expect(childState.turns[0]).toMatchObject({ state: 'complete' });
		expect(textOf(childState.turns[0] as never)).toBe('turn:1');
		const call = chatState(server, chat).turns[0].responseParts.find(part => part.kind === 'toolCall') as unknown as { toolCall: { toolCallId: string; content: Array<Record<string, unknown>> } };
		expect(call.toolCall.toolCallId).toBe(added?.summary.origin.toolCallId);
		expect(call.toolCall.content).toContainEqual({ type: 'subagent', resource: child, title: 'worker', agentName: 'worker', description: 'Says hello' });
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats?.map(summary => summary.resource)).toEqual([chat, child]);
		const stored = new AhpSessionStore(path.join(server.root, 'ahp')).all()[0];
		expect(stored.chats.map(stored => stored.resource)).toEqual([chat, child]);
		expect(childState.interactivity).toBe('read-only');
		const summary = server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats?.find(candidate => candidate.resource === child);
		expect(summary?.interactivity).toBe('read-only');
		expect(summary?.status).toBe(childState.status);

		await client.call('subscribe', { channel: child });
		ask(client, child, 'let me in');
		await client.waitFor(actions => actions.some(envelope => envelope.rejectionReason !== undefined));
		expect(client.actions().find(envelope => envelope.rejectionReason !== undefined)?.rejectionReason).toBe('A subagent chat is read-only.');
		expect(chatState(server, child).turns).toHaveLength(1);
		expect(chatState(server, child).activeTurn).toBeUndefined();
	});

	it('rejects a tool call completion that no client tool waits for', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await setManual(client);
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(has('chat/toolCallReady'));
		client.dispatch(chat, { type: 'chat/toolCallComplete', turnId, toolCallId: 'call-1', result: { success: true, pastTenseMessage: 'x' } } as unknown as StateAction);
		await client.waitFor(actions => actions.some(envelope => envelope.rejectionReason !== undefined));

		expect(client.actions().find(envelope => envelope.rejectionReason !== undefined)?.rejectionReason).toBe('No client tool call is waiting for this tool call.');
		cancel(client, chat, turnId);
		await client.waitFor(has('chat/turnCancelled', turnId));
	});

	it('shows an agent edit with its diff', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const file = path.join(server.root, 'f.txt');
		fs.writeFileSync(file, 'a\nb\n');
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit f.txt', kind: 'edit', status: 'pending', locations: [{ path: file }] },
			{ write: { path: file, text: 'a\nB\nc\n' } },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' },
		];
		const turnId = ask(client, chat, `emit:${JSON.stringify(steps)}`);
		await client.waitFor(has('chat/turnComplete', turnId));

		const complete = client.actions().map(({ action }) => action as unknown as { type: string; toolCallId: string; result: { content: Array<Record<string, any>> } }).find(action => action.type === 'chat/toolCallComplete');
		const edit = complete?.result.content.find(block => block.type === 'fileEdit') as Record<string, any>;
		expect(edit.diff).toEqual({ added: 2, removed: 1 });
		expect(edit.before.uri).toBe(pathToFileURL(file).href);
		const after = await client.call<{ data: string }>('resourceRead', { channel: ROOT, uri: edit.after.content.uri });
		const before = await client.call<{ data: string }>('resourceRead', { channel: ROOT, uri: edit.before.content.uri });
		expect([before.data, after.data]).toEqual(['a\nb\n', 'a\nB\nc\n']);
	});

	it('keeps a terminal with its session', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const steps = [
			{ sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'Run', kind: 'execute', status: 'in_progress', rawInput: { command: 'echo hi' } },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'x1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] },
		];
		const turnId = ask(client, chat, `emit:${JSON.stringify(steps)}`);
		await client.waitFor(has('chat/turnComplete', turnId));

		const terminal = `ahp-terminal:/${chat.split('/').pop()}/x1`;
		const { snapshot } = await client.call<{ snapshot: { state: { lifecycle: { status: string }; content: unknown[] } } }>('subscribe', { channel: terminal });
		expect(snapshot.state.lifecycle.status).toBe('exited');
		const stored = new AhpSessionStore(path.join(server.root, 'ahp')).all()[0];
		expect(stored.terminals[terminal]).toMatchObject({ title: 'echo hi', lifecycle: { status: 'exited' }, content: [{ value: 'hi' }] });
	});

	it('shows a notice when the agent starts fresh', async () => {
		const server = await started('no-resume');
		const client = await open(server);
		const chat = await chatIn(server, client);
		const first = ask(client, chat, 'turn');
		await client.waitFor(has('chat/turnComplete', first));
		await server.runs.close(server.ahp.sessions.runOf(chat)?.runId as string);
		const second = ask(client, chat, 'turn');
		await client.waitFor(has('chat/turnComplete', second));

		const turn = chatState(server, chat).turns[1];
		expect(turn.responseParts.find(part => part.kind === 'systemNotification')).toMatchObject({ content: 'The agent starts this turn without the earlier conversation.' });
		expect(textOf(turn as never)).toBe('turn:1');
	});
});


describe('switching agents mid-chat', () => {
	const FRAMING = 'The conversation so far in this chat, held with another assistant (oldest first):';
	const SWITCH_MODELS = [
		{ id: 'mock/mock-1', agent: 'mock', name: 'Mock 1' },
		{ id: 'mock/mock-2', agent: 'mock', name: 'Mock 2' },
		{ id: 'other/mock-1', agent: 'other', name: 'Other 1' },
	];
	const twoAgents = (otherEnabled = true): Promise<RunningServer> =>
		start([{ adapter: mockAdapter() }, { adapter: mockAdapter({ id: 'other' }), enabled: otherEnabled }], { token: 't', models: SWITCH_MODELS });

	async function askOn(client: AhpClient, chat: string, text: string, model: string): Promise<string> {
		const turnId = `t${++turnCount}`;
		client.dispatch(chat, { type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message: { text, origin: { kind: 'user' }, model: { id: model } } } as unknown as StateAction);
		await client.waitFor(has('chat/turnComplete', turnId) as never).catch(() => undefined);
		return turnId;
	}

	const firstPrompt = (server: RunningServer, chat: string): string => {
		const entry = server.runs.read(server.ahp.sessions.runOf(chat)?.runId as string)?.entries.find(item => item.type === 'prompt') as { prompt: Array<{ text?: string }> } | undefined;
		return entry?.prompt[0].text ?? '';
	};

	it('closes the run, opens one on the other agent and hands over the conversation', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const before = server.ahp.sessions.runOf(chat);
		expect(before?.agent).toBe('mock');
		await askOn(client, chat, 'second words', 'other/mock-1');

		const after = server.ahp.sessions.runOf(chat);
		expect(after?.runId).not.toBe(before?.runId);
		expect(after?.agent).toBe('other');
		expect(await server.runs.close(before?.runId as string)).toBe(false);
		const prompt = firstPrompt(server, chat);
		expect(prompt.startsWith(`${FRAMING}\n<conversation_so_far>\n`)).toBe(true);
		expect(prompt).toContain('User: first words');
		expect(prompt).toContain('Assistant: hello');
		expect(chatState(server, chat).turns).toHaveLength(2);
	});

	it('sends no handoff on the turn after a switch', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		await askOn(client, chat, 'second words', 'other/mock-1');
		const run = server.ahp.sessions.runOf(chat);
		await askOn(client, chat, 'third words', 'other/mock-1');

		expect(server.ahp.sessions.runOf(chat)?.runId).toBe(run?.runId);
		const prompts = (server.runs.read(run?.runId as string)?.entries ?? []).filter(item => item.type === 'prompt') as Array<{ prompt: Array<{ text?: string }> }>;
		expect(prompts).toHaveLength(2);
		expect(prompts[1].prompt.map(block => block.text)).toEqual(['third words']);
	});

	it('keeps the run for a model of the same agent', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const run = server.ahp.sessions.runOf(chat);
		await askOn(client, chat, 'second words', 'mock/mock-2');

		expect(server.ahp.sessions.runOf(chat)?.runId).toBe(run?.runId);
		const prompts = (server.runs.read(run?.runId as string)?.entries ?? []).filter(item => item.type === 'prompt') as Array<{ prompt: Array<{ text?: string }> }>;
		expect(prompts[1].prompt.map(block => block.text)).toEqual(['second words']);
	});

	it('treats a stored run without an agent as matching', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const run = server.ahp.sessions.runOf(chat);
		server.ahp.sessions.setRun(chat, { runId: run?.runId as string, agentSessionId: run?.agentSessionId });
		await askOn(client, chat, 'second words', 'mock/mock-1');

		expect(server.ahp.sessions.runOf(chat)?.runId).toBe(run?.runId);
	});

	it('fails the turn and clears the run when the model names no agent that can be found', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const old = server.ahp.sessions.runOf(chat);
		await askOn(client, chat, 'second words', 'ghost/mock-1');

		const error = client.actions().map(({ action }) => action as unknown as { type: string; part?: { error: { message: string } } }).find(action => action.type === 'chat/error');
		expect(error?.part?.error.message).toMatch(/Unknown model "ghost\/mock-1"/);
		expect(server.ahp.sessions.runOf(chat)).toBeUndefined();
		expect(await server.runs.close(old?.runId as string)).toBe(false);

		await askOn(client, chat, 'third words', 'mock/mock-1');
		const fresh = server.ahp.sessions.runOf(chat);
		expect(fresh?.runId).toBeTruthy();
		expect(fresh?.runId).not.toBe(old?.runId);
		expect(firstPrompt(server, chat).startsWith(FRAMING)).toBe(true);
	});

	it('keeps the run for a turn that names no model', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const run = server.ahp.sessions.runOf(chat);
		const turnId = ask(client, chat, 'second words');
		await client.waitFor(has('chat/turnComplete', turnId));

		expect(server.ahp.sessions.runOf(chat)?.runId).toBe(run?.runId);
	});

	it('hands over the conversation when a same-agent reopen has no agent session to resume', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const old = server.ahp.sessions.runOf(chat);
		await server.runs.close(old?.runId as string);
		server.ahp.sessions.setRun(chat, { runId: old?.runId as string, agent: 'mock' });
		await askOn(client, chat, 'second words', 'mock/mock-1');

		expect(server.ahp.sessions.runOf(chat)?.runId).not.toBe(old?.runId);
		const prompt = firstPrompt(server, chat);
		expect(prompt.startsWith(FRAMING)).toBe(true);
		expect(prompt).toContain('User: first words');
	});

	it('sends no handoff when a same-agent reopen resumes the saved session', async () => {
		const server = await twoAgents();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const old = server.ahp.sessions.runOf(chat);
		expect(old?.agentSessionId).toBeTruthy();
		await server.runs.close(old?.runId as string);
		await askOn(client, chat, 'second words', 'mock/mock-1');

		const run = server.ahp.sessions.runOf(chat);
		expect(run?.runId).not.toBe(old?.runId);
		const prompts = (server.runs.read(run?.runId as string)?.entries ?? []).filter(item => item.type === 'prompt') as Array<{ prompt: Array<{ text?: string }> }>;
		expect(prompts[0].prompt.map(block => block.text)).toEqual(['second words']);
	});

	it('fails the turn when the agent switched to is turned off, and the next turn opens cleanly', async () => {
		const server = await twoAgents(false);
		const client = await open(server);
		const chat = await chatIn(server, client);
		await askOn(client, chat, 'first words', 'mock/mock-1');
		const old = server.ahp.sessions.runOf(chat);
		const failed = `t${++turnCount}`;
		client.dispatch(chat, { type: 'chat/turnStarted', turnId: failed, startedAt: new Date().toISOString(), message: { text: 'second words', origin: { kind: 'user' }, model: { id: 'other/mock-1' } } } as unknown as StateAction);
		await client.waitFor(has('chat/error') as never);

		const error = client.actions().map(({ action }) => action as unknown as { type: string; part?: { error: { message: string } } }).find(action => action.type === 'chat/error');
		expect(error?.part?.error.message).toMatch(/turned off/);
		expect(server.ahp.sessions.runOf(chat)).toBeUndefined();
		expect(await server.runs.close(old?.runId as string)).toBe(false);

		await askOn(client, chat, 'third words', 'mock/mock-1');
		const fresh = server.ahp.sessions.runOf(chat);
		expect(fresh?.runId).toBeTruthy();
		expect(fresh?.runId).not.toBe(old?.runId);
		const prompt = firstPrompt(server, chat);
		expect(prompt.startsWith(FRAMING)).toBe(true);
		expect(prompt).toContain('User: first words');
	});

	it('shows the context use, and refreshes the root once per changed window size', async () => {
		const server = await started();
		const client = await open(server);
		await client.call('subscribe', { channel: ROOT });
		const chat = await chatIn(server, client);
		const usage = (used: number, size: number) => ({ sessionUpdate: 'usage_update', used, size });
		const turnId = ask(client, chat, `emit:${JSON.stringify([usage(10, 1000), usage(20, 1000), usage(30, 2000)])}`);
		await client.waitFor(has('chat/turnComplete', turnId));

		const usages = client.actions().filter(({ action }) => action.type === 'chat/usage').map(({ action }) => (action as unknown as { usage: unknown }).usage);
		expect(usages).toEqual([10, 20, 30].map(inputTokens => ({ inputTokens, outputTokens: 0, model: 'mock/mock-1' })));
		const refreshed = client.actions().filter(({ action }) => action.type === 'root/agentsChanged');
		expect(refreshed).toHaveLength(2);
		const windowOf = (envelope: { action: StateAction }): unknown =>
			(envelope.action as unknown as { agents: Array<{ models: Array<{ maxContextWindow?: number }> }> }).agents[0].models[0].maxContextWindow;
		expect(refreshed.map(windowOf)).toEqual([1000, 2000]);
	});
});
