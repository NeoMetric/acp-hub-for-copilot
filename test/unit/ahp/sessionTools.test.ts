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
