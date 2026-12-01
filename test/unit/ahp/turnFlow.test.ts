/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ROOT, type ChatState, type SessionState, type StateAction } from '../../../src/hosts/ahp/protocol';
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
	await client.call('createSession', { channel: resource, provider: 'mock', workingDirectories: [pathToFileURL(server.root).href] });
	const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: resource });
	const chat = snapshot.state.defaultChat as string;
	await client.call('subscribe', { channel: chat });
	return chat;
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
		const run = server.ahp.sessions.runOf(chat);
		expect(run?.runId).toBeTruthy();
		expect(run?.agentSessionId).toBe(server.runs.sessionIdOf(run?.runId as string));
	});

	it('asks for permission and resumes after approval', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(has('chat/toolCallReady'));

		const ready = client.actions().find(({ action }) => action.type === 'chat/toolCallReady')?.action as unknown as { toolCallId: string; options: Array<{ id: string }> };
		expect(ready.toolCallId).toBe('call-1');
		expect(ready.options.map(option => option.id)).toEqual(['allow_once', 'reject_once']);
		client.dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId: 'call-1', approved: true, confirmed: 'user-action', selectedOptionId: 'allow_once' } as unknown as StateAction);
		await client.waitFor(has('chat/turnComplete', turnId));

		expect(textOf(chatState(server, chat).turns[0] as never)).toContain('allow_once');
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
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(has('chat/toolCallReady'));
		cancel(client, chat, turnId);
		await client.waitFor(has('chat/turnCancelled', turnId));
		client.dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId: 'call-1', approved: true, confirmed: 'user-action', selectedOptionId: 'allow_once' } as unknown as StateAction);
		await client.waitFor(actions => actions.some(envelope => envelope.rejectionReason !== undefined));

		expect(client.actions().find(envelope => envelope.rejectionReason !== undefined)?.rejectionReason).toBe('No confirmation is waiting for this tool call.');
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
