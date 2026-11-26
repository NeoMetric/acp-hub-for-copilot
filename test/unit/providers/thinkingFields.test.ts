import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { streamChat, type WireEvent } from '../../../src/hosts/vscode/serverClient';

const servers: http.Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});

async function thoughtsOf(deltas: Record<string, unknown>[]): Promise<string[]> {
	const server = http.createServer((_request, response) => {
		response.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const delta of deltas) {
			response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
		}
		response.write('data: [DONE]\n\n');
		response.end();
	});
	servers.push(server);
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
	const events: WireEvent[] = [];
	await streamChat({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, {}, new AbortController().signal, event => events.push(event));
	return events.flatMap(event => event.type === 'thought' ? [event.text] : []);
}

describe('thinking in a streamed delta', () => {
	it('uses reasoning when reasoning_content is null', async () => {
		expect(await thoughtsOf([{ reasoning_content: null, reasoning: 'weighing it' }])).toEqual(['weighing it']);
	});

	it('uses reasoning when reasoning_content is empty', async () => {
		expect(await thoughtsOf([{ reasoning_content: '', reasoning: 'weighing it' }])).toEqual(['weighing it']);
	});

	it('prefers reasoning_content when both are text', async () => {
		expect(await thoughtsOf([{ reasoning_content: 'first', reasoning: 'second' }])).toEqual(['first']);
	});
});
