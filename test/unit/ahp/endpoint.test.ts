/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ROOT, type RootState } from '../../../src/hosts/ahp/protocol';
import { closeServers, mockAdapter, start } from '../engine/serverHarness';
import { connect, RpcError, type AhpClient } from './ahpClient';

const clients: AhpClient[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.close()));
	await closeServers();
});

async function open(url: string, token?: string): Promise<AhpClient> {
	const client = await connect(url, token);
	clients.push(client);
	return client;
}

const MODELS = [{ id: 'mock/mock-1', agent: 'mock', name: 'Mock One' }, { id: 'other/x', agent: 'other', name: 'Other' }];

async function started() {
	const server = await start([{ adapter: mockAdapter() }], { token: 't', models: MODELS });
	return server;
}

function initialize(client: AhpClient, extra: object = {}): Promise<{ protocolVersion: string; serverSeq: number; serverInfo: { name: string }; environment: { pathStyle: string }; defaultDirectory: string; snapshots: Array<{ resource: string; state: RootState; fromSeq: number }> }> {
	return client.call('initialize', { channel: ROOT, protocolVersions: ['1.1.0'], clientId: 'c1', initialSubscriptions: [ROOT], ...extra });
}

describe('the AHP endpoint', () => {
	it('refuses an upgrade without the token', async () => {
		const server = await started();
		await expect(connect(server.ahpUrl)).rejects.toThrow('HTTP 401');
	});

	it('accepts the token in the tkn query parameter', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		expect((await initialize(client)).protocolVersion).toBe('1.1.0');
	});

	it('initializes with the root snapshot listing the mock agent and its models', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		const result = await initialize(client);

		expect(result.serverInfo.name).toBe('acp-hub');
		expect(result.environment.pathStyle).toBe(process.platform === 'win32' ? 'windows' : 'posix');
		expect(result.defaultDirectory).toBe(pathToFileURL(os.homedir()).href);
		expect(result.snapshots).toHaveLength(1);
		const [snapshot] = result.snapshots;
		expect(snapshot.resource).toBe(ROOT);
		expect(snapshot.state.agents).toEqual([{
			provider: 'hub', displayName: 'ACP Hub', description: '', capabilities: { multipleChats: {} },
			models: [{ id: 'mock/mock-1', name: 'mock/Mock One', provider: 'hub' }, { id: 'other/x', name: 'other/Other', provider: 'hub' }],
		}]);
	});

	it('answers a windowed subscribe with an ordinary result', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		await initialize(client, { initialSubscriptions: [] });
		const result = await client.call<{ snapshot?: { resource: string }; flowControl?: unknown }>('subscribe', { channel: ROOT, flowControl: { maxBytes: 1024 } });

		expect(result.snapshot?.resource).toBe(ROOT);
		expect(result.flowControl).toBeUndefined();
	});

	it('answers unknown methods with -32601', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		await initialize(client);
		await expect(client.call('noSuchMethod', { channel: ROOT })).rejects.toMatchObject({ code: -32601 });
	});

	it('refuses unsupported protocol versions with -32005 and the supported list', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		const error = await initialize(client, { protocolVersions: ['2.0.0'] }).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(RpcError);
		expect(error).toMatchObject({ code: -32005, data: { supportedVersions: ['1.1.0'] } });
	});

	it('reconnect replays missed actions, or snapshots when the gap is too old', async () => {
		const server = await started();
		const first = await open(server.ahpUrl, 't');
		const { serverSeq } = await initialize(first);
		await first.close();

		server.ahp.channels.apply(ROOT, { type: 'root/activeSessionsChanged', activeSessions: 3 } as never);
		const second = await open(server.ahpUrl, 't');
		const replay = await second.call<{ type: string; actions: Array<{ serverSeq: number }>; missing: string[] }>('reconnect', { channel: ROOT, clientId: 'c1', lastSeenServerSeq: serverSeq, subscriptions: [ROOT, 'ahp-session:/gone'] });
		expect(replay.type).toBe('replay');
		expect(replay.actions.map(action => action.serverSeq)).toEqual([serverSeq + 1]);
		expect(replay.missing).toEqual(['ahp-session:/gone']);

		type Snapshots = { type: string; snapshots: Array<{ resource: string; state: RootState }> };
		const ahead = await (await open(server.ahpUrl, 't')).call<Snapshots>('reconnect', { channel: ROOT, clientId: 'c1', lastSeenServerSeq: serverSeq + 1000, subscriptions: [ROOT] });
		expect(ahead.type).toBe('snapshot');
		expect(ahead.snapshots[0].state.activeSessions).toBe(3);

		for (let count = 0; count < 2100; count++) {
			server.ahp.channels.apply(ROOT, { type: 'root/activeSessionsChanged', activeSessions: count } as never);
		}
		const stale = await (await open(server.ahpUrl, 't')).call<Snapshots>('reconnect', { channel: ROOT, clientId: 'c1', lastSeenServerSeq: serverSeq, subscriptions: [ROOT] });
		expect(stale.type).toBe('snapshot');
		expect(stale.snapshots[0].state.activeSessions).toBe(2099);
	});

	it('lets the server close while an AHP client is still connected', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		await initialize(client);

		const closed = new Promise<void>(resolve => server.server.close(() => resolve()));
		server.server.closeAllConnections();
		await expect(Promise.race([closed, new Promise<string>(resolve => setTimeout(() => resolve('hung'), 3000))])).resolves.toBeUndefined();
	});

	it('delivers actions on a subscribed channel and sends server requests with string ids', async () => {
		const server = await started();
		const client = await open(server.ahpUrl, 't');
		await initialize(client);
		server.ahp.channels.apply(ROOT, { type: 'root/activeSessionsChanged', activeSessions: 1 } as never);
		await client.waitFor(actions => actions.some(action => action.channel === ROOT));

		client.onRequest('echo', params => params);
		const [connection] = [...server.ahp.connections()];
		expect(await connection.request('echo', { value: 1 })).toEqual({ value: 1 });
	});
});
