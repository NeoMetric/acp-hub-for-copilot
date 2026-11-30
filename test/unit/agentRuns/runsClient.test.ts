/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RunClosedError, runsClient, type RunsClient } from '../../../src/hosts/vscode/agentRuns/runsClient';
import { ServerChatError } from '../../../src/hosts/vscode/serverClient';
import type { RunEventWire } from '../../../src/hosts/http/wire';

const servers: http.Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});

interface Seen {
	method?: string;
	url?: string;
	authorization?: string;
	body?: string;
}

async function serve(handler: (request: http.IncomingMessage, response: http.ServerResponse, body: string) => void, seen: Seen = {}): Promise<RunsClient> {
	const server = http.createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			seen.method = request.method;
			seen.url = request.url;
			seen.authorization = request.headers.authorization;
			seen.body = Buffer.concat(chunks).toString('utf8');
			handler(request, response, seen.body);
		});
	});
	servers.push(server);
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return runsClient(() => Promise.resolve({ baseUrl, token: 'tok' }));
}

function json(response: http.ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(value));
}

const PROMPT = { prompt: [{ type: 'text' as const, text: 'hi' }] };

describe('runsClient', () => {
	it('reads the events of a turn split at odd chunk boundaries, in order, and resolves', async () => {
		const events: RunEventWire[] = [
			{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'héllo' } } },
			{ type: 'update', update: { sessionUpdate: 'usage_update' } },
			{ type: 'end', stopReason: 'end_turn' },
		];
		const wire = Buffer.from(`: keep-alive\n\n${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}`, 'utf8');
		const client = await serve(async (_request, response) => {
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			for (let at = 0; at < wire.length; at += 7) {
				response.write(wire.subarray(at, at + 7));
				await new Promise(resolve => setTimeout(resolve, 2));
			}
			response.end();
		});
		const got: RunEventWire[] = [];

		await client.prompt('r1', PROMPT, event => got.push(event), new AbortController().signal);

		expect(got).toEqual(events);
	});

	it('sends the bearer token and the prompt body', async () => {
		const seen: Seen = {};
		const client = await serve((_request, response) => {
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.end(`data: ${JSON.stringify({ type: 'end', stopReason: 'end_turn' })}\n\n`);
		}, seen);

		await client.prompt('r1', PROMPT, () => undefined, new AbortController().signal);

		expect(seen).toMatchObject({ method: 'POST', url: '/v1/runs/r1/prompt', authorization: 'Bearer tok' });
		expect(JSON.parse(seen.body!)).toEqual(PROMPT);
	});

	it('throws RunClosedError on a 409 run_closed', async () => {
		const client = await serve((_request, response) => json(response, 409, { error: { message: 'closed', type: 'invalid_request_error', code: 'run_closed', param: null } }));

		await expect(client.prompt('r1', PROMPT, () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(RunClosedError);
	});

	it('throws RunClosedError on a 404, which is what a restarted server answers for an old run', async () => {
		const client = await serve((_request, response) => json(response, 404, { error: { message: 'Unknown run.' } }));

		await expect(client.prompt('r1', PROMPT, () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(RunClosedError);
	});

	it('throws a ServerChatError with the server\'s message on any other 409', async () => {
		const client = await serve((_request, response) => json(response, 409, { error: { message: 'A turn is already running in this run.', code: null } }));

		const failure = await client.prompt('r1', PROMPT, () => undefined, new AbortController().signal).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ServerChatError);
		expect(failure).not.toBeInstanceOf(RunClosedError);
		expect((failure as Error).message).toContain('A turn is already running in this run.');
	});

	it('swallows a 404 on reply and close', async () => {
		const client = await serve((_request, response) => json(response, 404, { error: { message: 'gone' } }));

		await expect(client.reply('r1', { id: 'x', permission: { cancelled: true } })).resolves.toBeUndefined();
		await expect(client.close('r1')).resolves.toBeUndefined();
		await expect(client.cancel('r1')).resolves.toBeUndefined();
	});

	it('answers undefined for the log of an unknown run, and the log otherwise', async () => {
		const missing = await serve((_request, response) => json(response, 404, { error: { message: 'Unknown run.' } }));
		const log = { runId: 'r1', agent: 'a', model: 'a/m', preset: 'agent-tools', entries: [] };
		const present = await serve((_request, response) => json(response, 200, log));

		expect(await missing.log('r1')).toBeUndefined();
		expect(await present.log('r1')).toEqual(log);
	});

	it('creates a run and lists the options', async () => {
		const seen: Seen = {};
		const client = await serve((request, response) => request.method === 'POST'
			? json(response, 201, { runId: 'r1', agent: 'a', model: 'a/m', preset: 'agent-tools' })
			: json(response, 200, { presets: [], agents: [] }), seen);

		expect(await client.create({ model: 'a/m', cwd: '/w', preset: 'agent-tools', clientTools: [] })).toMatchObject({ runId: 'r1' });
		expect(await client.options()).toEqual({ presets: [], agents: [] });
		expect(seen.url).toBe('/v1/runs/options');
	});

	it('resolves without throwing when the prompt is aborted', async () => {
		const client = await serve((_request, response) => {
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(': keep-alive\n\n');
		});
		const abort = new AbortController();

		const done = client.prompt('r1', PROMPT, () => undefined, abort.signal);
		setTimeout(() => abort.abort(), 50);

		await expect(done).resolves.toBeUndefined();
	});
});
