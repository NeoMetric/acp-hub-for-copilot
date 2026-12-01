/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest';
import type { RunClientToolWire, RunCreatedWire, RunEventWire, RunLogWire, RunOptionsWire } from '../../src/hosts/http/wire';
import { closeServers, mockAdapter, start } from './engine/serverHarness';

afterEach(closeServers);

const TOKEN = 'secret-token';
const UUID = '00000000-0000-4000-8000-000000000000';
const TOOL: RunClientToolWire = { name: 'do_a_thing', description: 'Does a thing', inputSchema: { type: 'object', properties: { answer: { type: 'number' } } }, category: 'other' };

async function boot(env?: Record<string, string>): Promise<string> {
	const server = await start([{ adapter: mockAdapter({ env }) }], { token: TOKEN });
	return server.url;
}

function call(url: string, method: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
	return fetch(url, {
		method,
		headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	});
}

async function create(url: string, overrides: Record<string, unknown> = {}): Promise<RunCreatedWire> {
	const response = await call(`${url}/v1/runs`, 'POST', { model: 'mock/mock-1', cwd: process.cwd(), preset: 'client-tools', clientTools: [], ...overrides });
	expect(response.status).toBe(201);
	return await response.json() as RunCreatedWire;
}

function prompt(url: string, runId: string, text: string, signal?: AbortSignal): Promise<Response> {
	return call(`${url}/v1/runs/${runId}/prompt`, 'POST', { prompt: [{ type: 'text', text }] }, signal);
}

/** The events of an SSE answer, as they arrive. */
async function* eventsOf(response: Response): AsyncGenerator<RunEventWire> {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			return;
		}
		buffer += decoder.decode(value, { stream: true });
		let at: number;
		while ((at = buffer.indexOf('\n\n')) >= 0) {
			const frame = buffer.slice(0, at);
			buffer = buffer.slice(at + 2);
			if (frame.startsWith('data: ')) {
				yield JSON.parse(frame.slice('data: '.length)) as RunEventWire;
			}
		}
	}
}

async function allEvents(response: Response): Promise<RunEventWire[]> {
	const events: RunEventWire[] = [];
	for await (const event of eventsOf(response)) {
		events.push(event);
	}
	return events;
}

function textOf(events: readonly RunEventWire[]): string {
	return events.flatMap(event => {
		const update = event.type === 'update' ? event.update as { sessionUpdate?: string; content?: { text?: string } } : undefined;
		return update?.sessionUpdate === 'agent_message_chunk' && update.content?.text ? [update.content.text] : [];
	}).join('');
}

describe('the runs routes', () => {
	it('need the bearer token', async () => {
		const url = await boot();

		const response = await fetch(`${url}/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

		expect(response.status).toBe(401);
	});

	it('list the presets each agent offers', async () => {
		const url = await boot();

		const options = await (await call(`${url}/v1/runs/options`, 'GET')).json() as RunOptionsWire;

		expect(options.presets.map(preset => preset.id)).toEqual(['agent-tools', 'client-tools']);
		expect(options.agents).toEqual([{ key: 'mock', displayName: 'mock', presets: ['client-tools'] }]);
	});

	it('open a run and stream a turn as events that end', async () => {
		const url = await boot();
		const run = await create(url);
		expect(run).toMatchObject({ agent: 'mock', model: 'mock/mock-1', preset: 'client-tools' });

		const response = await prompt(url, run.runId, 'hello');
		const events = await allEvents(response);

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('text/event-stream');
		expect(textOf(events)).toBe('hello');
		expect(events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});

	it('cancel the turn and settle the request when the client drops the stream, then take the next prompt', async () => {
		const url = await boot();
		const run = await create(url);
		const dropped = new AbortController();

		const response = await prompt(url, run.runId, 'permission', dropped.signal);
		for await (const event of eventsOf(response)) {
			if (event.type === 'request') {
				break;
			}
		}
		dropped.abort();

		const started = Date.now();
		let next: Response | undefined;
		while (!next || next.status === 409) {
			if (Date.now() - started > 5_000) {
				throw new Error('The next prompt was still refused after 5 s.');
			}
			next = await prompt(url, run.runId, 'hello');
			if (next.status === 409) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
		}
		const events = await allEvents(next);

		expect(next.status).toBe(200);
		expect(events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
		const log = await (await call(`${url}/v1/runs/${run.runId}`, 'GET')).json() as RunLogWire;
		const turnOne = textOf(log.entries.filter(entry => entry.turn === 1 && entry.type === 'update') as RunEventWire[]);
		expect(turnOne).toContain('"outcome":"cancelled"');
		expect(turnOne).not.toContain('allow_once');
	});

	it('take an answer once, and answer 404 to the same id again', async () => {
		const url = await boot();
		const run = await create(url);
		const response = await prompt(url, run.runId, 'permission');
		const events: RunEventWire[] = [];
		let requestId: string | undefined;
		let reply: Response | undefined;
		let again: Response | undefined;
		for await (const event of eventsOf(response)) {
			events.push(event);
			if (event.type === 'request' && event.request.kind === 'permission') {
				requestId = event.request.id;
				reply = await call(`${url}/v1/runs/${run.runId}/replies`, 'POST', { id: requestId, permission: { optionId: event.request.options[0].optionId } });
				again = await call(`${url}/v1/runs/${run.runId}/replies`, 'POST', { id: requestId, permission: { optionId: 'allow_once' } });
			}
		}

		expect(reply?.status).toBe(204);
		expect(again?.status).toBe(404);
		expect(textOf(events)).toContain('allow_once');
	});

	it('refuse an answer that is not shaped like one', async () => {
		const url = await boot();
		const run = await create(url);

		const response = await call(`${url}/v1/runs/${run.runId}/replies`, 'POST', { id: 'x' });

		expect(response.status).toBe(400);
	});

	it('answer 409 to a prompt while a turn runs, and let the turn go on until it is cancelled', async () => {
		const url = await boot({ MOCK_ACP_MODE: 'slow' });
		const run = await create(url);
		const first = await prompt(url, run.runId, 'go');
		const events: RunEventWire[] = [];
		const reading = (async () => { for await (const event of eventsOf(first)) { events.push(event); } })();
		const started = Date.now();
		while (textOf(events) !== 'working' && Date.now() - started < 5_000) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}

		const second = await prompt(url, run.runId, 'again');
		const body = await second.json() as { error: { message: string } };
		// The refused prompt must not have touched the running turn.
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(events.some(event => event.type === 'end' || event.type === 'error')).toBe(false);
		const cancelled = await call(`${url}/v1/runs/${run.runId}/cancel`, 'POST');
		await reading;

		expect(second.status).toBe(409);
		expect(body.error.message).toContain('already running');
		expect(cancelled.status).toBe(202);
		expect(events.at(-1)).toEqual({ type: 'end', stopReason: 'cancelled' });
	});

	it('answer 404 to a run that does not exist', async () => {
		const url = await boot();

		expect((await prompt(url, UUID, 'hi')).status).toBe(404);
		expect((await call(`${url}/v1/runs/${UUID}/cancel`, 'POST')).status).toBe(404);
		expect((await call(`${url}/v1/runs/${UUID}`, 'GET')).status).toBe(404);
	});

	it('serve the stored log of a run', async () => {
		const url = await boot();
		const run = await create(url);
		await allEvents(await prompt(url, run.runId, 'hello'));

		const log = await (await call(`${url}/v1/runs/${run.runId}`, 'GET')).json() as RunLogWire;

		expect(log).toMatchObject({ runId: run.runId, agent: 'mock', preset: 'client-tools' });
		expect(log.entries[0]).toMatchObject({ turn: 1, type: 'prompt' });
		expect(log.entries.at(-1)).toMatchObject({ turn: 1, type: 'end', stopReason: 'end_turn' });
	});

	it('keep the requestId a prompt carries in the stored log', async () => {
		const url = await boot();
		const run = await create(url);
		await allEvents(await call(`${url}/v1/runs/${run.runId}/prompt`, 'POST', { prompt: [{ type: 'text', text: 'hello' }], requestId: 'req-1' }));

		const log = await (await call(`${url}/v1/runs/${run.runId}`, 'GET')).json() as RunLogWire;

		expect(log.entries[0]).toMatchObject({ turn: 1, type: 'prompt', requestId: 'req-1' });
	});

	it('refuse a requestId that is not a string', async () => {
		const url = await boot();
		const run = await create(url);

		const response = await call(`${url}/v1/runs/${run.runId}/prompt`, 'POST', { prompt: [{ type: 'text', text: 'hello' }], requestId: 7 });

		expect(response.status).toBe(400);
	});

	it('close a run on DELETE, keep its log, and refuse a prompt with the run_closed code', async () => {
		const url = await boot();
		const run = await create(url);
		await allEvents(await prompt(url, run.runId, 'hello'));

		const deleted = await call(`${url}/v1/runs/${run.runId}`, 'DELETE');
		const again = await call(`${url}/v1/runs/${run.runId}`, 'DELETE');
		const refused = await prompt(url, run.runId, 'hello');
		const body = await refused.json() as { error: { code: string; message: string } };
		const log = await call(`${url}/v1/runs/${run.runId}`, 'GET');

		expect(deleted.status).toBe(204);
		expect(again.status).toBe(404);
		expect(refused.status).toBe(409);
		expect(body.error.code).toBe('run_closed');
		expect(log.status).toBe(200);
	});

	it('answer 404 to closing a run that does not exist', async () => {
		const url = await boot();

		expect((await call(`${url}/v1/runs/${UUID}`, 'DELETE')).status).toBe(404);
	});

	it('run a client tool through the client', async () => {
		const url = await boot();
		const run = await create(url, { clientTools: [TOOL] });
		const response = await prompt(url, run.runId, 'tool');
		const events: RunEventWire[] = [];

		for await (const event of eventsOf(response)) {
			events.push(event);
			if (event.type === 'request' && event.request.kind === 'client_tool_call') {
				const reply = await call(`${url}/v1/runs/${run.runId}/replies`, 'POST', { id: event.request.id, toolResult: { content: [{ type: 'text', text: 'X1' }] } });
				expect(reply.status).toBe(204);
			}
		}

		expect(textOf(events)).toContain('X1');
	});

	it('refuse a preset the agent does not offer, and name the ones it does', async () => {
		const url = await boot();

		const response = await call(`${url}/v1/runs`, 'POST', { model: 'mock/mock-1', cwd: process.cwd(), preset: 'agent-tools', clientTools: [] });
		const body = await response.json() as { error: { message: string } };

		expect(response.status).toBe(400);
		expect(body.error.message).toContain('client-tools');
	});

	it('refuse a body that lacks what a run needs', async () => {
		const url = await boot();

		expect((await call(`${url}/v1/runs`, 'POST', { model: 'mock/mock-1' })).status).toBe(400);
		expect((await call(`${url}/v1/runs`, 'POST', { model: 'nobody/x', cwd: process.cwd(), preset: 'client-tools', clientTools: [] })).status).toBe(404);
	});

	it('take the methods each route is for', async () => {
		const url = await boot();

		const put = await call(`${url}/v1/runs`, 'PUT', {});

		expect(put.status).toBe(405);
		expect(put.headers.get('allow')).toBe('POST');
		expect((await call(`${url}/v1/runs/options`, 'POST', {})).headers.get('allow')).toBe('GET');
		expect((await call(`${url}/v1/runs/${UUID}/prompt`, 'GET')).headers.get('allow')).toBe('POST');
	});

	it('answer a child\'s request on the child\'s replies route', async () => {
		const url = await boot();
		const run = await create(url);
		const child = `emit:${JSON.stringify([{ permission: { toolCallId: 'c1', title: 'Write a.txt', kind: 'edit' } }])}`;
		const parent = `emit:${JSON.stringify([{ call: { name: 'task', arguments: { name: 'worker', description: 'Asks', prompt: child } } }])}`;

		const events: RunEventWire[] = [];
		let answered: number | undefined;
		for await (const event of eventsOf(await prompt(url, run.runId, parent))) {
			events.push(event);
			if (event.type === 'child' && event.event.type === 'request' && event.event.request.kind === 'permission') {
				const reply = await call(`${url}/v1/runs/${event.agentId}/replies`, 'POST', { id: event.event.request.id, permission: { optionId: 'allow_once' } });
				answered = reply.status;
			}
		}

		expect(answered).toBe(204);
		const wrapped = events.flatMap(event => event.type === 'child' ? [event.event] : []);
		expect(textOf(wrapped)).toContain('allow_once');
		expect(events.at(-1)).toEqual({ type: 'end', stopReason: 'end_turn' });
	});
});
