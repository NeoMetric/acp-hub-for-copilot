/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ROOT, type ChatState, type SessionConfigSchema, type SessionState, type StateAction } from '../../../src/hosts/ahp/protocol';
import { closeServers, mockAdapter, start, type RunningServer } from '../engine/serverHarness';
import { connect, type AhpClient } from './ahpClient';

// A bare AHP client: it reports no folders and names no pickers, so everything runs on the neutral keys.

const clients: AhpClient[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.close()));
	await closeServers();
});

const started = (): Promise<RunningServer> =>
	start([{ adapter: mockAdapter() }], { token: 't', models: [{ id: 'mock/mock-1', agent: 'mock', name: 'Mock 1' }] });

async function open(server: RunningServer): Promise<AhpClient> {
	const client = await connect(server.ahpUrl, 't');
	clients.push(client);
	await client.call('initialize', { channel: ROOT, protocolVersions: ['1.1.0'], clientId: 'bare', initialSubscriptions: [] });
	return client;
}

async function chatIn(server: RunningServer, client: AhpClient): Promise<string> {
	await client.call('createSession', { channel: 'ahp-session:/s1', provider: 'hub', workingDirectories: [pathToFileURL(server.root).href] });
	const { snapshot } = await client.call<{ snapshot: { state: SessionState } }>('subscribe', { channel: 'ahp-session:/s1' });
	const chat = snapshot.state.defaultChat as string;
	await client.call('subscribe', { channel: chat });
	return chat;
}

let turnCount = 0;

function ask(client: AhpClient, chat: string, text: string, model = 'mock/mock-1'): string {
	const turnId = `any${++turnCount}`;
	client.dispatch(chat, { type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message: { text, origin: { kind: 'user' }, model: { id: model } } } as unknown as StateAction);
	return turnId;
}

const complete = (turnId: string) => (actions: ReadonlyArray<{ action: StateAction }>): boolean =>
	actions.some(({ action }) => action.type === 'chat/turnComplete' && (action as unknown as { turnId: string }).turnId === turnId);

const parts = (server: RunningServer, chat: string): Array<{ kind: string; content?: unknown }> =>
	(server.ahp.channels.state<ChatState>(chat) as ChatState).turns.flatMap(turn => turn.responseParts as never);

const autopilotNotices = (server: RunningServer, chat: string): unknown[] =>
	parts(server, chat).filter(part => part.kind === 'systemNotification' && String(part.content).startsWith('Autopilot:'));

describe('a client that knows nothing of any other client', () => {
	it('is offered the approval and mode pickers under neutral keys', async () => {
		const client = await open(await started());
		const config = await client.call<{ schema: SessionConfigSchema; values: Record<string, unknown> }>('resolveSessionConfig', { channel: ROOT, provider: 'hub' });

		expect(Object.keys(config.schema.properties)).toEqual(['approval', 'agentMode']);
		expect(config.values).toMatchObject({ approval: 'allowAll', agentMode: 'interactive' });
	});

	it('gets Allow all and Autopilot from the neutral keys', async () => {
		const server = await started();
		const client = await open(server);
		const chat = await chatIn(server, client);
		client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { approval: 'allowAll', agentMode: 'autopilot' } } as unknown as StateAction);
		await client.waitFor(actions => actions.some(({ action }) => action.type === 'session/configChanged'));
		const turnId = ask(client, chat, 'permission');
		await client.waitFor(complete(turnId), 15000);

		expect(client.actions().some(({ action }) => action.type === 'chat/toolCallReady')).toBe(false);
		expect(autopilotNotices(server, chat).length).toBeGreaterThan(0);
	}, 20000);

	it('ends an Autopilot turn quietly once the agent calls task_complete', async () => {
		// Tool names carry the hub's prefix only where the registry gives the agent a template, so this one is claude.
		const server = await start([{ adapter: mockAdapter({ id: 'claude' }) }], { token: 't', models: [{ id: 'claude/mock-1', agent: 'claude', name: 'Mock 1' }] });
		const client = await open(server);
		const chat = await chatIn(server, client);
		client.dispatch('ahp-session:/s1', { type: 'session/configChanged', config: { agentMode: 'autopilot' } } as unknown as StateAction);
		await client.waitFor(actions => actions.some(({ action }) => action.type === 'session/configChanged'));
		const turnId = ask(client, chat, 'emit:[{"call":{"name":"task_complete","arguments":{"summary":"done"}}}]', 'claude/mock-1');
		await client.waitFor(complete(turnId), 15000);

		expect(parts(server, chat).some(part => part.kind === 'systemNotification')).toBe(false);
		const toolCalls = client.actions().filter(({ action }) => action.type === 'chat/toolCallStart');
		expect(JSON.stringify(toolCalls)).not.toContain('task_complete');
	}, 20000);
});
