/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatState, SessionState, StateAction } from '../../../src/hosts/ahp/protocol';
import { ROOT } from '../../../src/hosts/ahp/protocol';
import { closeServers, mockAdapter, start, type RunningServer, type ServerOptions } from '../engine/serverHarness';
import { connect, type AhpClient } from './ahpClient';

const clients: AhpClient[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(clients.splice(0).map(client => client.close()));
	await closeServers();
});

const MODELS = [{ id: 'mock/mock-1', agent: 'mock', name: 'Mock 1' }];
const SESSION_TOOLS = ['create_session', 'get_current_session', 'list_sessions', 'list_models', 'send_message', 'get_session_context', 'rename_chat', 'archive_chat', 'delete_session'];

const started = (options: Partial<ServerOptions> = {}): Promise<RunningServer> =>
	start([{ adapter: mockAdapter() }], { token: 't', models: MODELS, ...options });

async function open(server: RunningServer, clientId = 'c1'): Promise<AhpClient> {
	const client = await connect(server.ahpUrl, 't');
	clients.push(client);
	await client.call('initialize', { channel: ROOT, protocolVersions: ['1.1.0'], clientId, initialSubscriptions: [] });
	return client;
}

/** Creates a session in the given folder (the server's by default) and subscribes the client to its chat. */
async function chatIn(server: RunningServer, client: AhpClient, resource = 'ahp-session:/s1', folder = server.root, extra: object = {}): Promise<string> {
	await client.call('createSession', { channel: resource, provider: 'hub', workingDirectories: [pathToFileURL(folder).href], ...extra });
	const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: resource });
	const chat = snapshot.state.defaultChat as string;
	await client.call('subscribe', { channel: chat });
	return chat;
}

const chatState = (server: RunningServer, chat: string): ChatState => server.ahp.channels.state<ChatState>(chat) as ChatState;
const sessionState = (server: RunningServer, session = 'ahp-session:/s1'): SessionState => server.ahp.channels.state<SessionState>(session) as SessionState;

let turnCount = 0;

function ask(client: AhpClient, chat: string, text: string): string {
	const turnId = `t${++turnCount}`;
	client.dispatch(chat, { type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message: { text, origin: { kind: 'user' } } } as unknown as StateAction);
	return turnId;
}

const has = (type: string, turnId?: string) => (actions: ReadonlyArray<{ action: StateAction }>): boolean =>
	actions.some(({ action }) => action.type === type && (turnId === undefined || (action as unknown as { turnId: string }).turnId === turnId));

const emitOf = (...calls: Array<{ name: string; arguments: object }>): string => `emit:${JSON.stringify(calls.map(call => ({ call })))}`;

async function until(condition: () => boolean, ms = 5000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error('Timed out waiting for the condition.');
		}
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}

const finished = (server: RunningServer, chat: string): boolean => chatState(server, chat)?.turns[0]?.state === 'complete';

interface Outcome { text: string; ok: boolean }

/** What the first tool call of the chat's latest turn returned. */
function outcomeOf(server: RunningServer, chat: string): Outcome {
	const turn = chatState(server, chat).turns.at(-1);
	const part = turn?.responseParts.find(candidate => candidate.kind === 'toolCall') as unknown as { toolCall: { success?: boolean; content?: Array<{ text?: string }> } };
	return { text: (part.toolCall.content ?? []).map(item => item.text ?? '').join(''), ok: part.toolCall.success === true };
}

/** Has the agent of the chat call one tool, and returns what it got back. */
async function callTool(server: RunningServer, client: AhpClient, chat: string, name: string, args: object = {}): Promise<Outcome> {
	const turnId = ask(client, chat, emitOf({ name, arguments: args }));
	await client.waitFor(has('chat/turnComplete', turnId));
	return outcomeOf(server, chat);
}

const jsonOf = (outcome: Outcome): any => JSON.parse(outcome.text);

/** The tool names the agent of the chat is offered. */
async function toolNames(server: RunningServer, client: AhpClient, chat: string): Promise<string[]> {
	const turnId = ask(client, chat, 'tools');
	await client.waitFor(has('chat/turnComplete', turnId));
	const turn = chatState(server, chat).turns.at(-1);
	const text = turn?.responseParts.filter(part => part.kind === 'markdown').map(part => String((part as { content?: unknown }).content)).join('') ?? '[]';
	return (JSON.parse(text) as Array<{ name: string }>).map(tool => tool.name);
}

const folderIn = (server: RunningServer, name: string): string => {
	const folder = path.join(server.root, name);
	fs.mkdirSync(folder, { recursive: true });
	return folder;
};

describe('the session tools', () => {
	it('offers the session tools to a top-level run and not to a subagent', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		expect(await toolNames(server, client, chat)).toEqual(expect.arrayContaining(SESSION_TOOLS));

		const task = { name: 'worker', description: 'Lists tools', prompt: 'tools', mode: 'sync' };
		const turnId = ask(client, chat, emitOf({ name: 'task', arguments: task }));
		await client.waitFor(has('chat/turnComplete', turnId));
		await until(() => sessionState(server).chats.length === 2);
		const child = sessionState(server).chats[1].resource;
		await until(() => finished(server, child));
		const listed = JSON.parse(chatState(server, child).turns[0].responseParts.filter(part => part.kind === 'markdown').map(part => String((part as { content?: unknown }).content)).join('')) as Array<{ name: string }>;
		expect(listed.map(tool => tool.name)).toContain('task');
		expect(listed.map(tool => tool.name)).not.toContain('create_session');
	});

	it('offers no session tools when the account switched the group off', async () => {
		const server = await started({ hubGroupsOff: () => ['sessions'] });
		const client = await open(server);
		const chat = await chatIn(server, client);
		const names = await toolNames(server, client, chat);
		expect(names).toContain('task_complete');
		expect(names.filter(name => SESSION_TOOLS.includes(name))).toEqual([]);
	});

	it('makes a peer chat in the current session with create_session and starts it', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const outcome = await callTool(server, client, chat, 'create_session', { relationship: 'currentSession', title: 'Side', prompt: 'hello' });
		expect(outcome.ok).toBe(true);

		const made = jsonOf(outcome);
		expect(made.session).toBe('ahp-session:/s1');
		const summaries = sessionState(server).chats;
		expect(summaries).toHaveLength(2);
		expect(summaries[1]).toMatchObject({ resource: made.chat, title: 'Side', origin: { kind: 'user' } });
		expect(made.chat).toMatch(/^ahp-chat:\//);
		await until(() => finished(server, made.chat));
		expect(chatState(server, made.chat).turns[0].message).toMatchObject({ text: 'hello', origin: { kind: 'agent' }, model: { id: 'mock/mock-1' } });
		expect(sessionState(server).title).toMatch(/^emit:/);
	});

	it('makes an independent session in the workspace with create_session and starts it', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const work = folderIn(server, 'work');
		const outcome = await callTool(server, client, chat, 'create_session', { relationship: 'independent', title: 'Other', prompt: 'hello', workspace: work });
		expect(outcome.ok).toBe(true);

		const made = jsonOf(outcome);
		expect(made.session).toMatch(/^ahp-session:\//);
		expect(made.session).not.toBe('ahp-session:/s1');
		const added = client.notifications().filter(notice => notice.method === 'root/sessionAdded').map(notice => (notice.params as { summary: { resource: string; workingDirectories: string[] } }).summary);
		expect(added.find(summary => summary.resource === made.session)?.workingDirectories[0]).toBe(pathToFileURL(work).href);
		expect(sessionState(server, made.session)).toMatchObject({ defaultChat: made.chat, title: 'Other', workingDirectories: [pathToFileURL(work).href] });
		await until(() => finished(server, made.chat));
		expect(chatState(server, made.chat).turns[0].message.origin).toEqual({ kind: 'agent' });
		expect(sessionState(server, made.session).chats).toHaveLength(1);
	});

	it('refuses a workspace for currentSession, a missing folder, a relative path and an unknown model', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const work = folderIn(server, 'work');
		const refused = [
			{ relationship: 'currentSession', title: 'a', prompt: 'hello', workspace: work },
			{ relationship: 'independent', title: 'b', prompt: 'hello', workspace: path.join(server.root, 'missing') },
			{ relationship: 'independent', title: 'c', prompt: 'hello', workspace: 'work' },
			{ relationship: 'currentSession', title: 'd', prompt: 'hello', model: 'mock/nothing' },
			{ relationship: 'sideways', title: 'e', prompt: 'hello' },
		];
		for (const args of refused) {
			const outcome = await callTool(server, client, chat, 'create_session', args);
			expect(outcome.ok, JSON.stringify(args)).toBe(false);
		}
		expect(sessionState(server).chats).toHaveLength(1);
		expect(server.ahp.sessions.records()).toHaveLength(1);
	});

	it('gives what it makes the approval and mode of the caller', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { approval: 'manual', agentMode: 'autopilot' } } as unknown as StateAction);
		await client.waitFor(has('session/configChanged'));
		const work = folderIn(server, 'work');

		const peer = jsonOf(await callTool(server, client, chat, 'create_session', { relationship: 'currentSession', title: 'Side', prompt: 'hello' }));
		const independent = jsonOf(await callTool(server, client, chat, 'create_session', { relationship: 'independent', title: 'Other', prompt: 'hello', workspace: work }));
		for (const made of [peer, independent]) {
			expect(server.ahp.sessions.approvalOf(made.chat)).toBe('manual');
			expect(server.ahp.sessions.modeOf(made.chat)).toBe('autopilot');
		}
	});

	it('opens an independent session\'s run with the caller\'s plugins and no client tools', async () => {
		const seen: Array<{ plugins?: readonly string[]; systemPromptAppend?: string }> = [];
		const adapter = { ...mockAdapter(), sessionParams: (input: { plugins?: readonly string[]; systemPromptAppend?: string }) => { seen.push(input); return {}; } };
		const server = await start([{ adapter }], { token: 't', models: MODELS });
		const create = vi.spyOn(server.runs, 'create');
		const client = await open(server);
		client.onRequest('resourceList', params => ({ entries: (params as { uri: string }).uri.endsWith('/rules') ? [{ name: 'one.md', type: 'file' }] : [] }));
		client.onRequest('resourceRead', params => ({ encoding: 'utf-8', data: (params as { uri: string }).uri.endsWith('/rules/one.md') ? 'client rule' : '{}' }));
		const chat = await chatIn(server, client, 'ahp-session:/s1', server.root, { activeClient: { clientId: 'c1', tools: [{ name: 'read_thing', description: 'Reads a thing' }], customizations: [{ type: 'plugin', id: 'p', uri: 'opaque:/p', name: 'P' }] } });
		const work = folderIn(server, 'work');
		const made = jsonOf(await callTool(server, client, chat, 'create_session', { relationship: 'independent', title: 'Other', prompt: 'hello', workspace: work }));
		await until(() => finished(server, made.chat));

		expect(create).toHaveBeenCalledTimes(2);
		expect(create.mock.calls[0][0].clientTools.map(tool => tool.name)).toEqual(['read_thing']);
		expect(create.mock.calls[1][0].clientTools).toEqual([]);
		expect(seen).toHaveLength(2);
		expect(seen[1].plugins).toHaveLength(1);
		expect(seen[1].systemPromptAppend).toContain('client rule');
	});

	it('refuses work nested three deep', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const step = (prompt: string): string => emitOf({ name: 'create_session', arguments: { relationship: 'currentSession', title: 'n', prompt } });
		const turnId = ask(client, chat, step(step(step(step('hello')))));
		await client.waitFor(has('chat/turnComplete', turnId));
		await until(() => sessionState(server).chats.length === 4);
		const deepest = sessionState(server).chats[3].resource;
		await until(() => finished(server, deepest));
		const outcome = outcomeOf(server, deepest);
		expect(outcome.ok).toBe(false);
		expect(sessionState(server).chats).toHaveLength(4);
	});

	it('refuses the fifty-first chat made in one session', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		// The chats are never run, so fifty are quick to make.
		vi.spyOn(server.ahp.turns, 'startTurn').mockReturnValue('turn');
		const many = Array.from({ length: 51 }, (_, index) => ({ name: 'create_session', arguments: { relationship: 'currentSession', title: `n${index}`, prompt: 'hello' } }));
		const turnId = ask(client, chat, emitOf(...many));
		await client.waitFor(has('chat/turnComplete', turnId), 60_000);
		const calls = chatState(server, chat).turns.at(-1)?.responseParts.filter(part => part.kind === 'toolCall') as unknown as Array<{ toolCall: { success?: boolean } }>;
		expect(calls.map(part => part.toolCall.success)).toEqual([...Array<boolean>(50).fill(true), false]);
		expect(sessionState(server).chats).toHaveLength(51);
	}, 90_000);

	it('reports the current session', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await callTool(server, client, chat, 'create_session', { relationship: 'currentSession', title: 'Side', prompt: 'hello' });
		const outcome = await callTool(server, client, chat, 'get_current_session');
		expect(outcome.ok).toBe(true);
		const record = jsonOf(outcome);
		expect(record).toMatchObject({ session: 'ahp-session:/s1', status: 'idle', archived: false, workingDirectories: [pathToFileURL(server.root).href] });
		expect(record.chats).toEqual([
			expect.objectContaining({ chat, main: true }),
			expect.objectContaining({ title: 'Side', main: false }),
		]);
	});

	it('lists sessions with the filters', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await chatIn(server, client, 'ahp-session:/s2', folderIn(server, 'two'));
		await chatIn(server, client, 'ahp-session:/s3', folderIn(server, 'three'));
		client.dispatch('ahp-session:/s3', { type: 'session/isArchivedChanged', isArchived: true } as unknown as StateAction);
		await client.waitFor(has('session/isArchivedChanged'));
		const list = async (args: object = {}): Promise<string[]> => {
			const outcome = await callTool(server, client, chat, 'list_sessions', args);
			expect(outcome.ok).toBe(true);
			return (jsonOf(outcome).sessions as Array<{ session: string }>).map(record => record.session).sort();
		};

		expect(await list()).toEqual(['ahp-session:/s1', 'ahp-session:/s2']);
		expect(await list({ includeArchived: true })).toEqual(['ahp-session:/s1', 'ahp-session:/s2', 'ahp-session:/s3']);
		expect(await list({ status: ['archived'] })).toEqual(['ahp-session:/s3']);
		expect(await list({ status: ['idle'] })).toEqual(['ahp-session:/s1', 'ahp-session:/s2']);
		expect(await list({ status: ['inProgress'] })).toEqual([]);
		expect(await list({ workspace: folderIn(server, 'two') })).toEqual(['ahp-session:/s2']);
		expect(await list({ workspace: pathToFileURL(folderIn(server, 'two')).href })).toEqual(['ahp-session:/s2']);
		expect(await list({ session: 'ahp-session:/s3' })).toEqual(['ahp-session:/s3']);
		expect(await list({ createdAfter: '2999-01-01T00:00:00Z' })).toEqual([]);
		expect(await list({ createdBefore: '2000-01-01T00:00:00Z' })).toEqual([]);
		expect(await list({ createdAfter: '2000-01-01T00:00:00Z', createdBefore: '2999-01-01T00:00:00Z' })).toEqual(['ahp-session:/s1', 'ahp-session:/s2']);
	});

	it('lists the models by agent', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const outcome = await callTool(server, client, chat, 'list_models');
		expect(outcome.ok).toBe(true);
		expect(jsonOf(outcome)).toMatchObject({ agents: [{ agent: 'mock', models: [{ id: 'mock/mock-1', name: 'Mock 1' }] }] });
	});
});

/** Adds a chat to the session, subscribes the client to it and returns its URI. */
async function peerIn(server: RunningServer, client: AhpClient, name = 'peer', session = 'ahp-session:/s1'): Promise<string> {
	const peer = server.ahp.sessions.addPeerChat(session, { resource: `ahp-chat:/${name}`, title: name });
	await client.call('subscribe', { channel: peer });
	return peer;
}

/** Marks a chat as running a turn without running one, so a message sent to it stays queued. */
const makeBusy = (server: RunningServer, chat: string): void => server.ahp.channels.update<ChatState>(chat, state => ({
	...state, activeTurn: { id: 'busy', startedAt: new Date().toISOString(), message: { text: 'x', origin: { kind: 'user' } }, responseParts: [], usage: undefined },
} as unknown as ChatState));

const queuedTexts = (server: RunningServer, chat: string): string[] => (chatState(server, chat).queuedMessages ?? []).map(entry => entry.message.text);
const startedFrom = (client: AhpClient, id: string) => client.actions().filter(({ action }) => action.type === 'chat/turnStarted' && (action as unknown as { queuedMessageId?: string }).queuedMessageId === id);
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 300));

describe('send_message', () => {
	it('queues on another chat and it runs; a session URI targets its default chat', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		const other = await chatIn(server, client, 'ahp-session:/s2', folderIn(server, 'two'));

		const sent = await callTool(server, client, chat, 'send_message', { session: peer, message: 'hi there' });
		expect(sent.ok, sent.text).toBe(true);
		const result = jsonOf(sent);
		expect(result).toMatchObject({ revision: 1, chat: peer, session: 'ahp-session:/s1' });
		expect(typeof result.messageId).toBe('string');
		await until(() => finished(server, peer));
		expect(chatState(server, peer).turns[0].message).toMatchObject({ text: 'hi there', origin: { kind: 'agent' } });
		expect(startedFrom(client, result.messageId)).toHaveLength(1);

		const viaSession = await callTool(server, client, chat, 'send_message', { session: 'ahp-session:/s2', message: 'to the session' });
		expect(viaSession.ok, viaSession.text).toBe(true);
		expect(jsonOf(viaSession).chat).toBe(other);
		await until(() => finished(server, other));
		expect(chatState(server, other).turns[0].message.text).toBe('to the session');
	});

	it('replaces and cancels the caller\'s own pending message, checked by expectedRevision', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		makeBusy(server, peer);

		const first = jsonOf(await callTool(server, client, chat, 'send_message', { session: peer, message: 'one' }));
		expect(first).toMatchObject({ revision: 1, status: 'pending' });
		expect(queuedTexts(server, peer)).toEqual(['one']);

		const replaced = await callTool(server, client, chat, 'send_message', { operation: 'replace', session: peer, messageId: first.messageId, expectedRevision: 1, message: 'two' });
		expect(replaced.ok, replaced.text).toBe(true);
		expect(jsonOf(replaced)).toMatchObject({ messageId: first.messageId, revision: 2 });
		expect(queuedTexts(server, peer)).toEqual(['two']);

		const stale = await callTool(server, client, chat, 'send_message', { operation: 'replace', session: peer, messageId: first.messageId, expectedRevision: 1, message: 'three' });
		expect(stale.ok).toBe(false);
		expect(queuedTexts(server, peer)).toEqual(['two']);

		const cancelled = await callTool(server, client, chat, 'send_message', { operation: 'cancel', session: peer, messageId: first.messageId, expectedRevision: 2 });
		expect(cancelled.ok, cancelled.text).toBe(true);
		expect(queuedTexts(server, peer)).toEqual([]);
		const gone = await callTool(server, client, chat, 'send_message', { operation: 'cancel', session: peer, messageId: first.messageId, expectedRevision: 2 });
		expect(gone.ok).toBe(false);
	});

	it('refuses to replace or cancel a message the caller did not send', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		makeBusy(server, peer);
		server.ahp.turns.queue(peer, { text: 'not yours', origin: { kind: 'user' } } as never);
		const id = chatState(server, peer).queuedMessages?.[0].id as string;

		for (const operation of ['replace', 'cancel']) {
			const outcome = await callTool(server, client, chat, 'send_message', { operation, session: peer, messageId: id, expectedRevision: 1, message: 'mine' });
			expect(outcome.ok, operation).toBe(false);
		}
		expect(queuedTexts(server, peer)).toEqual(['not yours']);
	});

	it('reports processing and then completed for a message that already started', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);

		const sent = jsonOf(await callTool(server, client, chat, 'send_message', { session: peer, message: 'late-late-late-late-late-hi' }));
		expect(sent.status).toBe('processing');
		const args = { session: peer, messageId: sent.messageId, expectedRevision: 1, message: 'again' };

		const replacing = await callTool(server, client, chat, 'send_message', { operation: 'replace', ...args });
		expect(replacing.ok, replacing.text).toBe(true);
		expect(jsonOf(replacing)).toMatchObject({ action: 'notReplaced', status: 'processing' });
		const cancelling = await callTool(server, client, chat, 'send_message', { operation: 'cancel', ...args });
		expect(jsonOf(cancelling)).toMatchObject({ action: 'notCancelled', status: 'processing' });

		await until(() => finished(server, peer));
		const later = await callTool(server, client, chat, 'send_message', { operation: 'cancel', ...args });
		expect(later.ok, later.text).toBe(true);
		expect(jsonOf(later)).toMatchObject({ action: 'notCancelled', status: 'completed' });
	});

	it('starts a message queued behind a running turn once, when that turn completes', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		expect(server.ahp.turns.startTurn(peer, { text: 'late-late-late-late-late-late-late-late-turn', origin: { kind: 'user' } } as never)).toBeTruthy();

		const sent = jsonOf(await callTool(server, client, chat, 'send_message', { session: peer, message: 'next' }));
		expect(sent).toMatchObject({ action: 'queued', status: 'pending' });
		await until(() => chatState(server, peer).turns.length === 2 && chatState(server, peer).turns[1].state === 'complete');
		await settle();

		expect(startedFrom(client, sent.messageId)).toHaveLength(1);
		expect(chatState(server, peer).turns).toHaveLength(2);
		expect(chatState(server, peer).turns[1].message.text).toBe('next');
		expect(chatState(server, peer).queuedMessages ?? []).toEqual([]);
	});

	it('refuses steering, the caller\'s own chat and session, and an unknown target', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		const refused = [
			{ session: peer, message: 'hi', delivery: 'steer' },
			{ session: chat, message: 'hi' },
			{ session: 'ahp-session:/s1', message: 'hi' },
			{ session: 'ahp-session:/nothing', message: 'hi' },
			{ session: peer },
		];
		for (const args of refused) {
			const outcome = await callTool(server, client, chat, 'send_message', args);
			expect(outcome.ok, JSON.stringify(args)).toBe(false);
		}
		expect((await callTool(server, client, chat, 'send_message', refused[0])).text).toMatch(/steer/i);
		expect(chatState(server, peer).turns).toHaveLength(0);
		expect(queuedTexts(server, peer)).toEqual([]);
	});
});

describe('get_session_context', () => {
	const turnsOf = (count: number, extra: (index: number) => object[] = () => []) => Array.from({ length: count }, (_, index) => ({
		id: `u${index}`, state: 'complete', usage: undefined,
		message: { text: `question ${index}`, origin: { kind: 'user' } },
		responseParts: [{ kind: 'markdown', id: `m${index}`, content: `answer ${index}` }, ...extra(index)],
	}));
	const seed = (server: RunningServer, chat: string, turns: object[]): void => server.ahp.channels.update<ChatState>(chat, state => ({ ...state, turns } as unknown as ChatState));

	it('bounds the transcript and pages a long reply', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		const long = 'x'.repeat(8000) + 'y'.repeat(1000);
		seed(server, peer, [...turnsOf(59), { ...turnsOf(1)[0], id: 'long', responseParts: [{ kind: 'markdown', id: 'm', content: long }] }]);

		const limited = jsonOf(await callTool(server, client, chat, 'get_session_context', { session: peer, transcriptLimit: 99 }));
		expect(limited.transcript).toHaveLength(50);
		expect(limited.truncated).toBe(true);
		expect(limited.transcript.at(-1)).toMatchObject({ turn: 60, state: 'complete', assistantTruncated: true, responseTurnId: 'long' });
		expect(limited.transcript[0].turn).toBe(11);
		expect(jsonOf(await callTool(server, client, chat, 'get_session_context', { session: peer })).transcript).toHaveLength(10);

		const first = jsonOf(await callTool(server, client, chat, 'get_session_context', { session: peer, responseTurnId: 'long' }));
		expect(first.assistant).toBe(long.slice(0, 8000));
		expect(first).toMatchObject({ responseOffset: 0, responseLength: 9000, nextResponseOffset: 8000, truncated: true });
		const rest = jsonOf(await callTool(server, client, chat, 'get_session_context', { session: peer, responseTurnId: 'long', responseOffset: 8000 }));
		expect(rest.assistant).toBe('y'.repeat(1000));
		expect(rest.truncated).toBe(false);
		expect(rest.nextResponseOffset).toBeUndefined();

		for (const args of [{ session: peer, responseTurnId: 'nothing' }, { session: peer, detail: 'everything' }, { session: peer, transcriptLimit: 0 }, { session: peer, responseOffset: 5 }, { session: 'ahp-session:/nothing' }]) {
			expect((await callTool(server, client, chat, 'get_session_context', args)).ok, JSON.stringify(args)).toBe(false);
		}
	});

	it('differs by detail and lists the caller\'s own pending messages', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		const call = { kind: 'toolCall', toolCall: { toolCallId: 'c1', toolName: 'grep', displayName: 'Grep', status: 'completed', toolInput: 'i'.repeat(500) } };
		seed(server, peer, turnsOf(1, () => [call]).map(turn => ({ ...turn, message: { ...turn.message, text: 'q'.repeat(2000) }, responseParts: [{ kind: 'markdown', id: 'm', content: 'a'.repeat(3000) }, call] })));
		makeBusy(server, peer);
		const sent = jsonOf(await callTool(server, client, chat, 'send_message', { session: peer, message: 'later' }));

		const at = async (detail: string) => jsonOf(await callTool(server, client, chat, 'get_session_context', { session: peer, detail }));
		const [summary, digest, full] = [await at('summary'), await at('digest'), await at('full')];
		expect(summary.transcript[0].toolCalls).toBeUndefined();
		expect(digest.transcript[0].toolCalls).toEqual(['grep']);
		expect(full.transcript[0].toolCalls).toEqual([{ name: 'grep', input: expect.stringMatching(/^i{199}…$/) }]);
		expect(summary.transcript[0].user).toHaveLength(160);
		expect(digest.transcript[0].user).toHaveLength(300);
		expect(full.transcript[0].user).toHaveLength(1000);
		expect([summary, digest, full].map(context => context.transcript[0].assistant.length)).toEqual([140, 800, 2000]);
		expect(summary.messagesSentByMe).toEqual([{ messageId: sent.messageId, revision: 1, delivery: 'queue', status: 'pending', message: 'later' }]);
		expect(summary).toMatchObject({ session: 'ahp-session:/s1', chat: peer, detail: 'summary' });
	});
});

describe('rename_chat', () => {
	it('renames a default chat and its session, and a peer chat alone', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		const summaryOf = (resource: string) => sessionState(server).chats.find(entry => entry.resource === resource);

		const own = await callTool(server, client, chat, 'rename_chat', { title: 'Main work' });
		expect(own.ok, own.text).toBe(true);
		expect(sessionState(server).title).toBe('Main work');
		expect(chatState(server, chat).title).toBe('Main work');
		expect(summaryOf(chat)?.title).toBe('Main work');
		expect(client.actions().some(({ action }) => action.type === 'session/titleChanged' && (action as unknown as { title: string }).title === 'Main work')).toBe(true);

		const other = await callTool(server, client, chat, 'rename_chat', { chat: peer, title: 'Side task' });
		expect(other.ok, other.text).toBe(true);
		expect(sessionState(server).title).toBe('Main work');
		expect(chatState(server, peer).title).toBe('Side task');
		expect(summaryOf(peer)?.title).toBe('Side task');

		const bySession = await callTool(server, client, chat, 'rename_chat', { chat: 'ahp-session:/s1', title: 'Renamed' });
		expect(bySession.ok, bySession.text).toBe(true);
		expect(sessionState(server).title).toBe('Renamed');
	});

	it('refuses a title over 200 characters, an empty one, an unknown chat and a mismatched session', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		await chatIn(server, client, 'ahp-session:/s2', folderIn(server, 'two'));
		const peer = await peerIn(server, client);
		expect((await callTool(server, client, chat, 'rename_chat', { title: 'a'.repeat(200) })).ok).toBe(true);
		const refused = [
			{ title: 'a'.repeat(201) }, { title: '  ' }, { title: 'ok', chat: 'ahp-chat:/nothing' }, { title: 'ok', chat: peer, session: 'ahp-session:/s2' },
		];
		for (const args of refused) {
			expect((await callTool(server, client, chat, 'rename_chat', args)).ok, JSON.stringify(args)).toBe(false);
		}
		expect(chatState(server, peer).title).toBe('peer');
	});
});

describe('archive_chat', () => {
	const archivedBit = 1 << 6;

	it('archives a peer chat alone, with its summary in the session', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const peer = await peerIn(server, client);
		const outcome = await callTool(server, client, chat, 'archive_chat', { chat: peer });
		expect(outcome.ok, outcome.text).toBe(true);

		expect(client.actions().some(({ action }) => action.type === 'chat/isArchivedChanged' && (action as unknown as { isArchived: boolean }).isArchived)).toBe(true);
		expect(chatState(server, peer).status & archivedBit).toBe(archivedBit);
		expect(sessionState(server).chats.find(entry => entry.resource === peer)?.status).toBe(chatState(server, peer).status);
		expect(sessionState(server).status & archivedBit).toBe(0);
	});

	it('archives the session for a default chat or a session URI', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		const two = await chatIn(server, client, 'ahp-session:/s2', folderIn(server, 'two'));
		await chatIn(server, client, 'ahp-session:/s3', folderIn(server, 'three'));

		expect((await callTool(server, client, chat, 'archive_chat', { chat: two })).ok).toBe(true);
		expect((await callTool(server, client, chat, 'archive_chat', { chat: 'ahp-session:/s3' })).ok).toBe(true);
		for (const session of ['ahp-session:/s2', 'ahp-session:/s3']) {
			expect(sessionState(server, session).status & archivedBit, session).toBe(archivedBit);
		}
		expect(client.actions().filter(({ action }) => action.type === 'session/isArchivedChanged')).toHaveLength(2);
		expect(client.actions().some(({ action }) => action.type === 'chat/isArchivedChanged')).toBe(false);
	});

	it('refuses the caller\'s chat and session, and an unknown chat', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		for (const target of [chat, 'ahp-session:/s1', 'ahp-chat:/nothing']) {
			expect((await callTool(server, client, chat, 'archive_chat', { chat: target })).ok, target).toBe(false);
		}
		expect(client.actions().some(({ action }) => action.type.endsWith('isArchivedChanged'))).toBe(false);
	});
});

describe('delete_session', () => {
	type Card = { turnId: string; toolCallId: string; options?: Array<{ id: string }> };
	/** The confirmation cards a client was shown: a tool call that is ready and offers options to choose from. */
	const cardsOf = (client: AhpClient, turnId?: string): Card[] => client.actions()
		.map(({ action }) => action as unknown as Card & { type: string })
		.filter(action => action.type === 'chat/toolCallReady' && action.options !== undefined && (turnId === undefined || action.turnId === turnId));

	/** Has the chat's agent call delete_session and answers the one card the user would see; returns the cards and the outcome. */
	async function deleteAnswering(server: RunningServer, client: AhpClient, chat: string, session: string, allow: boolean): Promise<{ cards: number; outcome: Outcome }> {
		const turnId = ask(client, chat, emitOf({ name: 'delete_session', arguments: { session } }));
		await client.waitFor(actions => actions.some(({ action }) => action.type === 'chat/toolCallReady' && (action as unknown as Card).turnId === turnId && (action as unknown as Card).options !== undefined));
		const ready = cardsOf(client, turnId)[0];
		const optionId = ready.options?.find(option => option.id.startsWith(allow ? 'allow' : 'reject'))?.id;
		client.dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId: ready.toolCallId, approved: allow, ...(allow ? { confirmed: 'user-action' } : { reason: 'denied' }), selectedOptionId: optionId } as unknown as StateAction);
		await client.waitFor(has('chat/turnComplete', turnId));
		return { cards: cardsOf(client, turnId).length, outcome: outcomeOf(server, chat) };
	}

	for (const approval of ['allow all', 'manual']) {
		it(`asks once and deletes only when allowed, in ${approval}`, async () => {
			const server = await started();
			const client = await open(server);
			const chat = await chatIn(server, client);
			await chatIn(server, client, 'ahp-session:/s2', folderIn(server, 'two'));
			if (approval === 'manual') {
				client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { approval: 'manual' } } as unknown as StateAction);
				await client.waitFor(has('session/configChanged'));
			}

			const denied = await deleteAnswering(server, client, chat, 'ahp-session:/s2', false);
			expect(denied.cards).toBe(1);
			expect(denied.outcome.ok).toBe(false);
			expect(server.ahp.sessions.records().map(record => record.session)).toContain('ahp-session:/s2');
			expect(client.notifications().some(notice => notice.method === 'root/sessionRemoved')).toBe(false);

			const allowed = await deleteAnswering(server, client, chat, 'ahp-session:/s2', true);
			expect(allowed.cards).toBe(1);
			expect(allowed.outcome.ok, allowed.outcome.text).toBe(true);
			expect(server.ahp.sessions.records().map(record => record.session)).toEqual(['ahp-session:/s1']);
			expect(client.notifications().filter(notice => notice.method === 'root/sessionRemoved')).toEqual([expect.objectContaining({ params: expect.objectContaining({ session: 'ahp-session:/s2' }) })]);
		});
	}

	it('refuses the caller\'s own session and an unknown one without asking', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		for (const session of ['ahp-session:/s1', 'ahp-session:/nothing', chat]) {
			const outcome = await callTool(server, client, chat, 'delete_session', { session });
			expect(outcome.ok, session).toBe(false);
		}
		expect(cardsOf(client)).toEqual([]);
		expect(server.ahp.sessions.records()).toHaveLength(1);
	});
});
