/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachAhp } from '../../../src/hosts/ahp/endpoint';
import { ROOT, type ChatState, type SessionConfigSchema, type SessionState, type SessionSummary, type StateAction } from '../../../src/hosts/ahp/protocol';
import { AhpSessionStore, type StoredSession } from '../../../src/hosts/ahp/sessionStore';
import { closeServers, mockAdapter, start, type RunningServer } from '../engine/serverHarness';
import { connect, type AhpClient } from './ahpClient';

const clients: AhpClient[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.close()));
	await closeServers();
});

async function open(server: RunningServer): Promise<AhpClient> {
	const client = await connect(server.ahpUrl, 't');
	clients.push(client);
	await client.call('initialize', { channel: ROOT, protocolVersions: ['1.1.0'], clientId: 'c1', initialSubscriptions: [] });
	return client;
}

const started = (): Promise<RunningServer> => start([{ adapter: mockAdapter() }], { token: 't' });

interface Config { schema: SessionConfigSchema; values: Record<string, unknown> }

const resolve = (client: AhpClient, extra: object = {}): Promise<Config> =>
	client.call<Config>('resolveSessionConfig', { channel: ROOT, provider: 'hub', ...extra });

const create = (client: AhpClient, resource: string, extra: object = {}): Promise<unknown> =>
	client.call('createSession', { channel: resource, provider: 'hub', ...extra });

async function snapshotOf<T>(client: AhpClient, channel: string): Promise<T> {
	return (await client.call<{ snapshot: { state: T } }>('subscribe', { channel })).snapshot.state;
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20));

async function restart(server: RunningServer, before?: (storeDir: string) => void): Promise<void> {
	await server.ahp.dispose();
	const storeDir = path.join(server.root, 'ahp');
	before?.(storeDir);
	(server as { ahp: unknown }).ahp = attachAhp(server.server, { runs: server.runs, token: 't', storeDir, clientFolders: server.clientFolders, log: () => undefined });
}

const vscodeNames = {
	approval: { key: 'autoApprove', manual: 'default', allowAll: 'autoApprove' },
	mode: { key: 'mode', interactive: 'interactive', autopilot: 'autopilot' },
};

describe('AHP sessions', () => {
	it('offers folder chips with the focused folder first', async () => {
		const server = await started();
		server.clientFolders.report('1', ['C:/a'], 1);
		server.clientFolders.report('2', ['C:/b'], 2);
		const config = await resolve(await open(server));

		expect(config.schema.required).toEqual([]);
		expect(config.schema.properties.folder).toMatchObject({
			enum: ['file:///C:/b', 'file:///C:/a'],
			enumLabels: ['b', 'a'],
			enumDescriptions: ['C:/b', 'C:/a'],
		});
		expect(config.schema.properties.folder.sessionMutable).toBeUndefined();
		expect(config.values.folder).toBe('file:///C:/b');
		expect(config.schema.properties).not.toHaveProperty('preset');
		expect(config.values).not.toHaveProperty('preset');
	});

	it('offers the approval and mode pickers, under neutral keys or the names a client reported', async () => {
		const server = await started();
		const client = await open(server);
		expect(Object.keys((await resolve(client)).schema.properties)).toEqual(['approval', 'agentMode']);
		expect((await resolve(client)).values).toMatchObject(		{ approval: 'allowAll', agentMode: 'interactive' });

		server.clientFolders.report('1', ['C:/a'], 1);
		server.clientFolders.setPickers('1', vscodeNames);
		const config = await resolve(client);
		expect(Object.keys(config.schema.properties)).toEqual(['folder', 'autoApprove', 'mode']);
		expect(config.values).toMatchObject({ autoApprove: 'autoApprove', mode: 'interactive' });
	});

	it('stores a chosen picker value and falls back to the default for an invalid one', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'], config: { approval: 'allowAll', agentMode: 'nonsense' } });

		const session = await snapshotOf<SessionState>(client, 'ahp-session:/s1');
		expect(session.config?.values).toMatchObject({ approval: 'allowAll', agentMode: 'interactive' });
		expect(server.ahp.sessions.approvalOf(session.defaultChat as string)).toBe('allowAll');
		expect(server.ahp.sessions.modeOf(session.defaultChat as string)).toBe('interactive');
	});

	it('keeps the names a session was created under after another client reports others', async () => {
		const server = await started();
		const client = await open(server);
		server.clientFolders.report('a', ['C:/a'], 1);
		server.clientFolders.setPickers('a', vscodeNames);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'], config: { autoApprove: 'autoApprove' } });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		expect(server.ahp.sessions.approvalOf(chatUri)).toBe('allowAll');

		server.clientFolders.report('b', ['C:/b'], 2);
		server.clientFolders.setPickers('b', { approval: { key: 'tools', manual: 'ask', allowAll: 'free' }, mode: { key: 'drive', interactive: 'with-me', autopilot: 'alone' } });
		await snapshotOf<ChatState>(client, chatUri);
		client.dispatch(chatUri, { type: 'chat/configChanged', config: { mode: 'autopilot', autoApprove: 'default' } } as never);
		await client.waitFor(actions => actions.some(e => e.action.type === 'chat/configChanged'));

		expect(server.ahp.sessions.modeOf(chatUri)).toBe('autopilot');
		expect(server.ahp.sessions.approvalOf(chatUri)).toBe('manual');
		await restart(server);
		expect(server.ahp.sessions.modeOf(chatUri)).toBe('autopilot');
	});

	it('reads a session-level value changed under the creating client\'s names after another client reports others', async () => {
		const server = await started();
		const client = await open(server);
		server.clientFolders.report('a', ['C:/a'], 1);
		server.clientFolders.setPickers('a', vscodeNames);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		expect(server.ahp.sessions.approvalOf(chatUri)).toBe('allowAll');

		client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { autoApprove: 'default' } } as never);
		await client.waitFor(actions => actions.some(e => e.action.type === 'session/configChanged'));
		expect(server.ahp.sessions.approvalOf(chatUri)).toBe('manual');
		client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { autoApprove: 'autoApprove' } } as never);
		await client.waitFor(actions => actions.filter(e => e.action.type === 'session/configChanged').length >= 2);
		server.clientFolders.report('b', ['C:/b'], 2);
		server.clientFolders.setPickers('b', { approval: { key: 'tools', manual: 'ask', allowAll: 'free' }, mode: { key: 'drive', interactive: 'with-me', autopilot: 'alone' } });

		expect(server.ahp.sessions.approvalOf(chatUri)).toBe('allowAll');
	});

	it('restores a stored session without picker names under the neutral ones', async () => {
		const server = await started();
		const at = '2026-01-01T00:00:00.000Z';
		await restart(server, storeDir => {
			const record: StoredSession = {
				resource: 'ahp-session:/old', createdAt: at,
				session: { provider: 'hub', title: 't', status: 1, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [], defaultChat: 'ahp-chat:/old', config: { schema: { type: 'object', properties: {} }, values: { approval: 'allowAll' } } } as unknown as SessionState,
				chats: [{ resource: 'ahp-chat:/old', title: 't', status: 1, modifiedAt: at, origin: { kind: 'user' }, turns: [] } as unknown as ChatState],
				terminals: {}, runs: {}, contents: {},
			};
			new AhpSessionStore(storeDir).save(record);
		});
		expect(server.ahp.sessions.approvalOf('ahp-chat:/old')).toBe('allowAll');
	});

	it('creates a session for the hub provider or none, and refuses another', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		await client.call('createSession', { channel: 'ahp-session:/s2', workingDirectories: ['file:///C:/w'] });
		expect((await snapshotOf<SessionState>(client, 'ahp-session:/s2')).provider).toBe('hub');
		await expect(create(client, 'ahp-session:/s3', { provider: 'claude', workingDirectories: ['file:///C:/w'] })).rejects.toMatchObject({ code: -32002 });
	});

	it('restores a session stored under another provider as the hub', async () => {
		const server = await started();
		const at = '2026-01-01T00:00:00.000Z';
		await restart(server, storeDir => {
			const record: StoredSession = {
				resource: 'ahp-session:/old', createdAt: at,
				session: { provider: 'claude', title: 't', status: 1, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [{ resource: 'ahp-chat:/old', title: 't', status: 1, modifiedAt: at, provider: 'claude' }], defaultChat: 'ahp-chat:/old' } as unknown as SessionState,
				chats: [{ resource: 'ahp-chat:/old', title: 't', status: 1, modifiedAt: at, origin: { kind: 'user' }, provider: 'claude', turns: [] } as unknown as ChatState],
				terminals: {}, runs: {}, contents: {},
			};
			new AhpSessionStore(storeDir).save(record);
		});
		const client = await open(server);
		const session = await snapshotOf<SessionState>(client, 'ahp-session:/old');
		expect(session.provider).toBe('hub');
		expect(session.chats[0].provider).toBe('hub');
		expect((await snapshotOf<ChatState>(client, 'ahp-chat:/old')).provider).toBe('hub');
		const { items } = await client.call<{ items: SessionSummary[] }>('listSessions', { channel: ROOT });
		expect(items[0].provider).toBe('hub');
	});

	it('accepts and ignores a preset in the client config', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/named'], config: { preset: 'x' } });

		expect((await snapshotOf<SessionState>(client, 'ahp-session:/s1')).workingDirectories).toEqual(['file:///C:/named']);
	});

	it('creates a session in the folder the client names', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/named'], activeClient: { clientId: 'c1', tools: [] } });

		const session = await snapshotOf<SessionState>(client, 'ahp-session:/s1');
		expect(session.workingDirectories).toEqual(['file:///C:/named']);
		expect(session.provider).toBe('hub');
		expect(session.activeClients).toEqual([{ clientId: 'c1', tools: [] }]);
		expect(session.chats).toHaveLength(1);
		expect(session.defaultChat).toBe(session.chats[0].resource);
		const chat = await snapshotOf<ChatState>(client, session.chats[0].resource);
		expect(chat.origin).toEqual({ kind: 'user' });
		expect(chat.turns).toEqual([]);

		await tick();
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.lifecycle).toBe('ready');
		expect(client.notifications().map(notice => notice.method)).toContain('root/sessionAdded');
	});

	it('announces a changed session summary to the root channel, with only the fields that changed', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		await tick();
		const changes = (): unknown[] => client.notifications().filter(notice => notice.method === 'root/sessionSummaryChanged').map(notice => notice.params);
		const before = changes().length;

		server.ahp.channels.apply('ahp-session:/s1', { type: 'session/titleChanged', title: 'Named' } as never);
		await tick();
		expect(changes().slice(before)).toEqual([{ channel: ROOT, session: 'ahp-session:/s1', changes: { title: 'Named' } }]);

		server.ahp.channels.apply('ahp-session:/s1', { type: 'session/titleChanged', title: 'Named' } as never);
		await tick();
		expect(changes().slice(before)).toHaveLength(1);
	});

	it('sends the chat catalog with a summary change when a chat changes', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		await tick();
		const chat = server.ahp.channels.state<SessionState>('ahp-session:/s1')?.defaultChat as string;
		const before = client.notifications().length;

		server.ahp.channels.apply('ahp-session:/s1', { type: 'session/chatUpdated', chat, changes: { title: 'Renamed' } } as never);
		await tick();
		const sent = client.notifications().slice(before).filter(notice => notice.method === 'root/sessionSummaryChanged');
		expect(sent).toHaveLength(1);
		expect((sent[0].params as { changes: SessionSummary }).changes.chats).toEqual([expect.objectContaining({ resource: chat, title: 'Renamed' })]);
	});

	it('creates a session in the default folder when none is named', async () => {
		const server = await started();
		server.clientFolders.report('1', ['C:/a'], 1);
		const client = await open(server);
		await create(client, 'ahp-session:/s1');
		expect((await snapshotOf<SessionState>(client, 'ahp-session:/s1')).workingDirectories).toEqual(['file:///C:/a']);

		await create(client, 'ahp-session:/s2', { config: { folder: 'file:///C:/chosen' } });
		expect((await snapshotOf<SessionState>(client, 'ahp-session:/s2')).workingDirectories).toEqual(['file:///C:/chosen']);
	});

	it('refuses a session without any folder', async () => {
		const server = await started();
		const client = await open(server);
		await expect(create(client, 'ahp-session:/s1')).rejects.toMatchObject({ code: -32602, message: 'Choose a folder for the session.' });
	});

	it('lists created sessions newest first', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/old', { workingDirectories: ['file:///C:/w'] });
		await create(client, 'ahp-session:/new', { workingDirectories: ['file:///C:/w'] });

		const { items } = await client.call<{ items: SessionSummary[] }>('listSessions', { channel: ROOT });
		expect(items.map(item => item.resource)).toEqual(['ahp-session:/new', 'ahp-session:/old']);
		expect(items[0]).toMatchObject({ provider: 'hub', workingDirectories: ['file:///C:/w'] });
	});

	it('restores sessions after a restart', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		await tick();
		await restart(server);

		const again = await open(server);
		const { items } = await again.call<{ items: SessionSummary[] }>('listSessions', { channel: ROOT });
		expect(items.map(item => item.resource)).toEqual(['ahp-session:/s1']);
		const session = await snapshotOf<SessionState>(again, 'ahp-session:/s1');
		expect(session.lifecycle).toBe('ready');
		expect(session.activeClients).toEqual([]);
		expect((await snapshotOf<ChatState>(again, chatUri)).resource).toBe(chatUri);
		await expect(again.call('fetchTurns', { channel: chatUri })).resolves.toEqual({});
		await expect(again.call('fetchTurns', { channel: chatUri, cursor: 'x' })).rejects.toMatchObject({ code: -32602 });
	});

	it('rejects turns and cancels in a restored read-only child chat', async () => {
		const server = await started();
		const child = 'ahp-chat:/child';
		const at = '2026-01-01T00:00:00.000Z';
		await restart(server, storeDir => {
			const summary = { resource: child, title: 'child', status: 1, modifiedAt: at, interactivity: 'read-only', origin: { kind: 'tool', chat: 'ahp-chat:/parent', toolCallId: 'task' } };
			const record: StoredSession = {
				resource: 'ahp-session:/restored', createdAt: at,
				session: { provider: 'hub', title: 't', status: 1, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [summary], defaultChat: child } as unknown as SessionState,
				chats: [{ ...summary, turns: [] } as unknown as ChatState], terminals: {}, runs: {}, contents: {},
			};
			new AhpSessionStore(storeDir).save(record);
		});
		const client = await open(server);
		await snapshotOf<ChatState>(client, child);
		client.dispatch(child, { type: 'chat/turnStarted', turnId: 't1', startedAt: at, message: { text: 'hello' } } as never);
		await client.waitFor(actions => actions.some(e => e.action.type === 'chat/turnStarted'));
		expect(client.actions().find(e => e.action.type === 'chat/turnStarted')?.rejectionReason).toBe('A subagent chat is read-only.');
		client.dispatch(child, { type: 'chat/turnCancelled', turnId: 't1', duration: 0 } as never);
		await client.waitFor(actions => actions.some(e => e.action.type === 'chat/turnCancelled'));
		expect(client.actions().find(e => e.action.type === 'chat/turnCancelled')?.rejectionReason).toBe('A subagent chat is read-only.');
		expect(server.ahp.channels.state<ChatState>(child)?.activeTurn).toBeUndefined();
	});

	it('keeps the other status flags when an interrupted turn ends as an error', async () => {
		const server = await started();
		const at = '2026-01-01T00:00:00.000Z';
		await restart(server, storeDir => {
			const record: StoredSession = {
				resource: 'ahp-session:/flags', createdAt: at,
				// InProgress | IsRead | IsArchived on the session, InProgress | IsRead on the chat.
				session: { provider: 'hub', title: 't', status: 104, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [{ resource: 'ahp-chat:/flags', title: 't', status: 40, modifiedAt: at }], defaultChat: 'ahp-chat:/flags' } as unknown as SessionState,
				chats: [{
					resource: 'ahp-chat:/flags', title: 't', status: 40, modifiedAt: at, origin: { kind: 'user' }, turns: [],
					activeTurn: { id: 'turn-1', startedAt: at, message: { text: 'hi' }, responseParts: [], usage: undefined },
				} as unknown as ChatState],
				terminals: {}, runs: {}, contents: {},
			};
			new AhpSessionStore(storeDir).save(record);
		});

		const client = await open(server);
		expect((await snapshotOf<ChatState>(client, 'ahp-chat:/flags')).status).toBe(34);
		const session = await snapshotOf<SessionState>(client, 'ahp-session:/flags');
		expect(session.status).toBe(98);
		expect(session.chats[0].status).toBe(34);
	});

	it('rejects a client action that lacks a required field, without storing it', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const session = await snapshotOf<SessionState>(client, 'ahp-session:/s1');
		const chatUri = session.defaultChat as string;
		await snapshotOf<ChatState>(client, chatUri);
		await tick();

		client.dispatch('ahp-session:/s1', { type: 'session/titleChanged' } as never, 1);
		client.dispatch(chatUri, { type: 'chat/turnStarted' } as never, 2);
		await client.waitFor(actions => actions.filter(action => action.rejectionReason !== undefined).length === 2);

		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.title).toBe('New session');
		expect(server.ahp.channels.state<ChatState>(chatUri)?.activeTurn).toBeUndefined();
		const saved = new AhpSessionStore(path.join(server.root, 'ahp')).all();
		expect(saved[0].session.title).toBe('New session');
		expect(saved[0].chats[0].activeTurn).toBeUndefined();
	});

	it('rejects an action sent to the wrong kind of channel', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		await snapshotOf<ChatState>(client, chatUri);
		await client.call('subscribe', { channel: ROOT });

		client.dispatch(chatUri, { type: 'session/titleChanged', title: 'Wrong' } as never, 1);
		client.dispatch('ahp-session:/s1', { type: 'chat/isReadChanged', isRead: true } as never, 2);
		client.dispatch(ROOT, { type: 'root/configChanged', config: {} } as never, 3);
		await client.waitFor(actions => actions.filter(action => action.rejectionReason !== undefined).length === 3);

		expect(server.ahp.channels.state<ChatState>(chatUri)?.title).toBe('New chat');
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.title).toBe('New session');
	});

	it('rejects an invalid action on a chat channel and applies a valid one', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		await snapshotOf<ChatState>(client, chatUri);

		client.dispatch(chatUri, { type: 'chat/isReadChanged', isRead: 'yes' } as never, 1);
		await client.waitFor(actions => actions.some(action => action.channel === chatUri && action.rejectionReason !== undefined));
		client.dispatch(chatUri, { type: 'chat/isReadChanged', isRead: true } as never, 2);
		await client.waitFor(actions => actions.some(action => action.channel === chatUri && action.origin?.clientSeq === 2 && action.rejectionReason === undefined));
	});

	it('does not wait for a hook before applying the same client\'s next action', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		await snapshotOf<ChatState>(client, chatUri);
		let calls = 0;
		server.ahp.sessions.hooks.onTurnStarted = () => { calls++; return new Promise<void>(() => undefined); };

		client.dispatch(chatUri, { type: 'chat/turnStarted', turnId: 't1', startedAt: '2026-01-01T00:00:00.000Z', message: { text: 'hi' } } as never, 1);
		client.dispatch(chatUri, { type: 'chat/isReadChanged', isRead: true } as never, 2);
		await client.waitFor(actions => actions.some(action => action.origin?.clientSeq === 2 && action.rejectionReason === undefined));
		expect(calls).toBe(1);
	});

	it('finishes an interrupted turn as an error on restart', async () => {
		const server = await started();
		await restart(server, storeDir => {
			const record: StoredSession = {
				resource: 'ahp-session:/cut',
				createdAt: '2026-01-01T00:00:00.000Z',
				session: { provider: 'hub', title: 't', status: 8, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [{ resource: 'ahp-chat:/cut', title: 't', status: 8, modifiedAt: '2026-01-01T00:00:00.000Z' }], defaultChat: 'ahp-chat:/cut' } as unknown as SessionState,
				chats: [{
					resource: 'ahp-chat:/cut', title: 't', status: 8, modifiedAt: '2026-01-01T00:00:00.000Z', origin: { kind: 'user' }, turns: [],
					activeTurn: { id: 'turn-1', startedAt: '2026-01-01T00:00:00.000Z', message: { text: 'hi' }, responseParts: [], usage: undefined },
				} as unknown as ChatState],
				terminals: {}, runs: { 'ahp-chat:/cut': { runId: 'run-1' } }, contents: {},
			};
			new AhpSessionStore(storeDir).save(record);
		});

		const client = await open(server);
		const chat = await snapshotOf<ChatState>(client, 'ahp-chat:/cut');
		expect(chat.activeTurn).toBeUndefined();
		expect(chat.turns).toHaveLength(1);
		expect(chat.turns[0]).toMatchObject({ id: 'turn-1', state: 'error' });
		expect(chat.turns[0].responseParts).toContainEqual(expect.objectContaining({ kind: 'error', error: expect.objectContaining({ errorType: 'host_restarted' }) }));
		const saved = new AhpSessionStore(path.join(server.root, 'ahp')).all();
		expect(saved[0].chats[0].activeTurn).toBeUndefined();
	});

	it('exits a terminal that was still running on restart', async () => {
		const server = await started();
		const terminal = 'ahp-terminal:/cut/x1';
		await restart(server, storeDir => {
			const record: StoredSession = {
				resource: 'ahp-session:/cut',
				createdAt: '2026-01-01T00:00:00.000Z',
				session: { provider: 'hub', title: 't', status: 8, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [{ resource: 'ahp-chat:/cut', title: 't', status: 8, modifiedAt: '2026-01-01T00:00:00.000Z' }], defaultChat: 'ahp-chat:/cut' } as unknown as SessionState,
				chats: [{ resource: 'ahp-chat:/cut', title: 't', status: 8, modifiedAt: '2026-01-01T00:00:00.000Z', origin: { kind: 'user' }, turns: [] } as unknown as ChatState],
				terminals: { [terminal]: { title: 'sleep', content: [], lifecycle: { status: 'running' }, isPty: false } as never },
				runs: {}, contents: {},
			};
			new AhpSessionStore(storeDir).save(record);
		});

		const client = await open(server);
		expect((await snapshotOf<{ lifecycle: { status: string } }>(client, terminal)).lifecycle.status).toBe('exited');
		expect(new AhpSessionStore(path.join(server.root, 'ahp')).all()[0].terminals[terminal].lifecycle.status).toBe('exited');
	});

	it('moves inline edit texts of an older record into files and serves them', async () => {
		const server = await started();
		const uri = 'ahp-hub-content:/cut/0';
		await restart(server, storeDir => {
			const record: StoredSession = {
				resource: 'ahp-session:/cut',
				createdAt: '2026-01-01T00:00:00.000Z',
				session: { provider: 'hub', title: 't', status: 8, lifecycle: 'ready', activeClients: [], workingDirectories: ['file:///C:/w'], chats: [{ resource: 'ahp-chat:/cut', title: 't', status: 8, modifiedAt: '2026-01-01T00:00:00.000Z' }], defaultChat: 'ahp-chat:/cut' } as unknown as SessionState,
				chats: [{ resource: 'ahp-chat:/cut', title: 't', status: 8, modifiedAt: '2026-01-01T00:00:00.000Z', origin: { kind: 'user' }, turns: [] } as unknown as ChatState],
				terminals: {}, runs: {}, contents: { [uri]: 'old text\n' },
			};
			new AhpSessionStore(storeDir).save(record);
		});

		const client = await open(server);
		expect(await client.call('resourceRead', { channel: ROOT, uri })).toMatchObject({ data: 'old text\n' });
		const [saved] = new AhpSessionStore(path.join(server.root, 'ahp')).all();
		expect(saved.contents).toEqual({});
		expect(Object.keys(saved.blobs ?? {})).toEqual([uri]);
		expect(JSON.stringify(saved)).not.toContain('old text');
	});

	it('keeps edit texts out of the record and deletes them with the session', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const big = 'x'.repeat(100_000);
		const uri = server.ahp.sessions.storeContent('ahp-session:/s1', big) as string;
		server.ahp.sessions.persist('ahp-session:/s1');
		expect(server.ahp.sessions.storeContent('ahp-session:/s1', big)).not.toBe(uri);

		const storeDir = path.join(server.root, 'ahp');
		const [saved] = new AhpSessionStore(storeDir).all();
		expect(JSON.stringify(saved).length).toBeLessThan(10_000);
		expect(fs.readdirSync(path.join(storeDir, 'contents')).flatMap(dir => fs.readdirSync(path.join(storeDir, 'contents', dir)))).toHaveLength(1);
		expect(await client.call('resourceRead', { channel: ROOT, uri })).toMatchObject({ data: big });

		await client.call('disposeSession', { channel: 'ahp-session:/s1' });
		expect(fs.readdirSync(path.join(storeDir, 'contents'))).toEqual([]);
	});

	it('survives a failing root refresh on its timer', async () => {
		const server = await started();
		const realSetInterval = global.setInterval;
		let tickFn: (() => void) | undefined;
		const spy = vi.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
			tickFn = fn;
			return realSetInterval(fn, ms);
		}) as typeof setInterval);
		try {
			await restart(server);
		} finally {
			spy.mockRestore();
		}
		await open(server);
		const failing = vi.spyOn(server.runs, 'models').mockImplementation(() => { throw new Error('boom'); });
		try {
			expect(tickFn).toBeDefined();
			expect(() => tickFn?.()).not.toThrow();
			expect(failing).toHaveBeenCalled();
		} finally {
			failing.mockRestore();
		}
	});

	it('skips a corrupt stored session on restart', async () => {
		const server = await started();
		await restart(server, storeDir => {
			fs.mkdirSync(path.join(storeDir, 'sessions'), { recursive: true });
			fs.writeFileSync(path.join(storeDir, 'sessions', 'broken.json'), '{ not json');
		});
		const client = await open(server);
		await expect(client.call('listSessions', { channel: ROOT })).resolves.toEqual({ items: [] });
	});

	it('removes a disposed session and its stored file', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		const chatUri = (await snapshotOf<SessionState>(client, 'ahp-session:/s1')).defaultChat as string;
		await tick();
		await client.call('disposeSession', { channel: 'ahp-session:/s1' });

		expect(server.ahp.channels.has('ahp-session:/s1')).toBe(false);
		expect(server.ahp.channels.has(chatUri)).toBe(false);
		expect(new AhpSessionStore(path.join(server.root, 'ahp')).all()).toEqual([]);
		expect(client.notifications().map(notice => notice.method)).toContain('root/sessionRemoved');
	});

	it('echoes client actions and rejects host-only actions from a client', async () => {
		const server = await started();
		const client = await open(server);
		await create(client, 'ahp-session:/s1', { workingDirectories: ['file:///C:/w'] });
		await snapshotOf<SessionState>(client, 'ahp-session:/s1');

		client.dispatch('ahp-session:/s1', { type: 'session/titleChanged', title: 'Renamed' } as never, 7);
		await client.waitFor(actions => actions.some(action => action.action.type === 'session/titleChanged'));
		const echoed = client.actions().find(action => action.action.type === 'session/titleChanged');
		expect(echoed?.origin).toEqual({ clientId: 'c1', clientSeq: 7 });
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.title).toBe('Renamed');

		client.dispatch('ahp-session:/s1', { type: 'session/creationFailed', error: { errorType: 'x', message: 'x' } } as never, 8);
		await client.waitFor(actions => actions.some(action => action.rejectionReason !== undefined));
		expect(client.actions().find(action => action.rejectionReason)?.rejectionReason).toBe('Only the host sends this action.');
		expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.lifecycle).not.toBe('failed');
	});

	describe('createChat', () => {
		let folder = '';
		const chatsOf = (server: RunningServer): SessionState['chats'] => server.ahp.channels.state<SessionState>('ahp-session:/s1')?.chats ?? [];

		async function withSession(): Promise<{ server: RunningServer; client: AhpClient }> {
			const server = await start([{ adapter: mockAdapter() }], { token: 't', models: [{ id: 'mock/mock-1', agent: 'mock', name: 'Mock 1' }] });
			const client = await open(server);
			folder = pathToFileURL(server.root).href;
			await create(client, 'ahp-session:/s1', { workingDirectories: [folder] });
			await snapshotOf<SessionState>(client, 'ahp-session:/s1');
			return { server, client };
		}

		it('adds a plain peer chat', async () => {
			const { server, client } = await withSession();
			await client.call('createChat', { channel: 'ahp-session:/s1', chat: 'ahp-chat:/peer', title: 'Side work' });

			const added = chatsOf(server).find(chat => chat.resource === 'ahp-chat:/peer');
			expect(added).toMatchObject({ title: 'Side work', origin: { kind: 'user' } });
			expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')).toMatchObject({ title: 'Side work', origin: { kind: 'user' }, workingDirectories: [folder], turns: [] });
			expect(client.actions().some(({ action }) => action.type === 'session/chatAdded')).toBe(true);
		});

		it('titles a peer chat New chat when none is given', async () => {
			const { server, client } = await withSession();
			await client.call('createChat', { channel: 'ahp-session:/s1', chat: 'ahp-chat:/peer' });
			expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')?.title).toBe('New chat');
		});

		it('starts the first turn of a chat created with an initialMessage', async () => {
			const { server, client } = await withSession();
			await client.call('createChat', { channel: 'ahp-session:/s1', chat: 'ahp-chat:/peer', initialMessage: { text: 'hello', origin: { kind: 'user' } } });
			// The turn starts as the chat is added, so it cannot be subscribed to first; its state shows it ran.
			await vi.waitFor(() => expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')?.turns).toHaveLength(1));
			expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')?.turns[0]).toMatchObject({ state: 'complete', message: { text: 'hello' } });
			expect(server.ahp.channels.state<SessionState>('ahp-session:/s1')?.title).toBe('New session');
		});

		it('keeps a peer chat and its summary after a restart', async () => {
			const { server, client } = await withSession();
			await client.call('createChat', { channel: 'ahp-session:/s1', chat: 'ahp-chat:/peer', title: 'Side work' });
			await tick();
			await restart(server);

			const again = await open(server);
			expect(await snapshotOf<ChatState>(again, 'ahp-chat:/peer')).toMatchObject({ title: 'Side work', origin: { kind: 'user' } });
			expect(chatsOf(server).find(chat => chat.resource === 'ahp-chat:/peer')).toMatchObject({ title: 'Side work' });
		});

		it('keeps a message queued during a turn queued after a restart, and starts none', async () => {
			const { server, client } = await withSession();
			await client.call('createChat', { channel: 'ahp-session:/s1', chat: 'ahp-chat:/peer' });
			await client.call('subscribe', { channel: 'ahp-chat:/peer' });
			// A busy chat keeps the queued message from starting, as a running turn would.
			server.ahp.channels.update<ChatState>('ahp-chat:/peer', state => ({
				...state, activeTurn: { id: 'busy', startedAt: new Date().toISOString(), message: { text: 'x', origin: { kind: 'user' } }, responseParts: [], usage: undefined },
			} as unknown as ChatState));
			client.dispatch('ahp-chat:/peer', { type: 'chat/pendingMessageSet', kind: 'queued', id: 'q1', message: { text: 'later', origin: { kind: 'user' } } } as unknown as StateAction);
			await vi.waitFor(() => expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')?.queuedMessages).toHaveLength(1));
			await tick();
			await restart(server);

			const again = await open(server);
			const restored = await snapshotOf<ChatState>(again, 'ahp-chat:/peer');
			expect(restored.queuedMessages?.map(entry => entry.id)).toEqual(['q1']);
			await new Promise(resolve => setTimeout(resolve, 300));
			expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')?.turns.some(turn => turn.message.text === 'later')).toBe(false);
			expect(server.ahp.channels.state<ChatState>('ahp-chat:/peer')?.queuedMessages?.map(entry => entry.id)).toEqual(['q1']);
		});

		it('refuses source, workingDirectories, an unknown provider, an unknown session and a used chat URI', async () => {
			const { server, client } = await withSession();
			const refused: object[] = [
				{ channel: 'ahp-session:/s1', chat: 'ahp-chat:/a', source: { kind: 'fork', chat: chatsOf(server)[0].resource, turnId: 't' } },
				{ channel: 'ahp-session:/s1', chat: 'ahp-chat:/b', workingDirectories: [folder] },
				{ channel: 'ahp-session:/s1', chat: 'ahp-chat:/c', provider: 'claude' },
				{ channel: 'ahp-session:/none', chat: 'ahp-chat:/d' },
				{ channel: 'ahp-session:/s1', chat: chatsOf(server)[0].resource },
			];
			for (const params of refused) {
				await expect(client.call('createChat', params)).rejects.toMatchObject({ code: -32602 });
			}
			expect(chatsOf(server)).toHaveLength(1);
		});
	});
});
