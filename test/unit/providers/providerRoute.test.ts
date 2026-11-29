import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, ProviderCall } from '../../../src/core/provider';
import type { ConfiguredProvider } from '../../../src/engine/providers/directory';
import type { ProviderRuntime } from '../../../src/engine/providers/runtime';
import { forwardProviderChat } from '../../../src/hosts/http/providerRoute';

type Handler = (request: http.IncomingMessage, response: http.ServerResponse, body: Record<string, unknown>) => void | Promise<void>;

interface Seen {
	headers: http.IncomingHttpHeaders;
	body: Record<string, unknown>;
}

const servers: http.Server[] = [];
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
	const server = http.createServer(handler);
	servers.push(server);
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function readJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(chunk as Buffer);
	}
	return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
}

const adapter: ProviderAdapter = {
	type: 'opencode-go',
	idPrefix: 'opencode',
	displayName: 'OpenCode Go',
	defaultBaseUrl: 'http://unused/v1',
	listModels: async () => [],
	requestHeaders: turn => ({ 'x-opencode-session': turn.conversationId }),
};

describe('forwardProviderChat under a prefix', () => {
	it('records the turn under the key, not the prefix', async () => {
		const upstream = await listen((request, response) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'glm', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })); request.resume(); });
		const recordTurn = vi.fn();
		const client = await listen(async (request, response) => {
			const body = await readJson(request);
			const provider: ConfiguredProvider = {
				id: 'opencode-k1',
				record: { id: 'opencode-k1', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] },
				prefix: 'opencode',
				aliases: [],
				adapter,
				displayName: 'OpenCode Go',
				baseUrl: upstream.url,
				headers: {},
			};
			const runtime = { directory: { callOf: async () => ({ baseUrl: upstream.url, key: 'k', headers: {}, fetch: globalThis.fetch }) }, recordTurn } as unknown as ProviderRuntime;
			await forwardProviderChat({ runtime, provider, model: 'glm', publicModel: 'opencode/glm', body, request, response, keepAliveMs: 10_000, version: '9.9.9', log: () => undefined });
		});

		const answer = await fetch(client.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'opencode/glm', messages: [{ role: 'user', content: 'hi' }] }) });

		expect(answer.status).toBe(200);
		expect(recordTurn.mock.calls[0][0]).toBe('opencode-k1');
	});
});

describe('forwardProviderChat', () => {
	let seen: Seen | undefined;
	let upstreamHandler: Handler;
	let upstreamUrl: string;
	let clientUrl: string;
	let upstreamClosed: Promise<void>;
	let logs: string[];
	let recordTurn: ReturnType<typeof vi.fn>;
	let call: ProviderCall | undefined;
	let adapterOverride: Partial<ProviderAdapter>;
	let headersTimeoutMs: number | undefined;
	let baseUrlOverride: string | undefined;

	beforeEach(async () => {
		seen = undefined;
		logs = [];
		recordTurn = vi.fn();
		adapterOverride = {};
		headersTimeoutMs = undefined;
		baseUrlOverride = undefined;
		upstreamHandler = (_request, response) => { response.end('{}'); };
		let markClosed = () => { };
		upstreamClosed = new Promise<void>(resolve => { markClosed = resolve; });
		const upstream = await listen(async (request, response) => {
			const body = await readJson(request);
			seen = { headers: request.headers, body };
			response.on('close', markClosed);
			await upstreamHandler(request, response, body);
		});
		upstreamUrl = upstream.url;
		call = { baseUrl: upstreamUrl, key: 'k', headers: {}, fetch: globalThis.fetch };
		const client = await listen(async (request, response) => {
			const body = await readJson(request);
			const provider: ConfiguredProvider = {
				id: 'opencode-work',
				record: { id: 'opencode-work', type: 'opencode-go', label: 'work', prefix: 'opencode-work', aliases: [] },
				prefix: 'opencode-work',
				aliases: [],
				adapter: { ...adapter, ...adapterOverride },
				displayName: 'OpenCode Go · work',
				baseUrl: baseUrlOverride ?? upstreamUrl,
				headers: {},
			};
			const runtime = { directory: { callOf: async () => call }, recordTurn } as unknown as ProviderRuntime;
			await forwardProviderChat({
				runtime, provider, model: 'glm', publicModel: 'opencode-work/glm', body, request, response,
				keepAliveMs: 10_000, version: '9.9.9', log: message => logs.push(message), headersTimeoutMs,
			});
		});
		clientUrl = client.url;
	});

	afterEach(async () => {
		for (const server of servers.splice(0)) {
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});

	const post = (body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) => fetch(`${clientUrl}/v1/chat/completions`, {
		method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal,
	});

	const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
	const startSse = (response: http.ServerResponse) => response.writeHead(200, { 'Content-Type': 'text/event-stream' });

	it('streams chunks through as they arrive, model rewritten, tool-call deltas and reasoning_content intact', async () => {
		let release: () => void = () => { };
		const gate = new Promise<void>(resolve => { release = resolve; });
		const events = [
			{ model: 'glm', choices: [{ index: 0, delta: { reasoning_content: 'think' } }] },
			{ model: 'glm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"a"' } }] } }] },
			{ model: 'glm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] },
		];
		upstreamHandler = async (_request, response) => {
			startSse(response);
			response.write(sse(events[0]));
			await gate;
			response.write(sse(events[1]));
			await sleep(50);
			response.write(sse(events[2]));
			response.end('data: [DONE]\n\n');
		};
		const reply = await post({ model: 'opencode-work/glm', stream: true, messages: [{ role: 'user', content: 'hi' }] });
		expect(reply.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
		const reader = reply.body!.getReader();
		const decoder = new TextDecoder();
		const first = decoder.decode((await reader.read()).value);
		expect(first).toContain('"reasoning_content":"think"');
		release();
		let text = first;
		for (let part = await reader.read(); !part.done; part = await reader.read()) {
			text += decoder.decode(part.value);
		}
		const data = text.split('\n\n').filter(Boolean).map(event => event.replace(/^data: /, ''));
		expect(data.at(-1)).toBe('[DONE]');
		const parsed = data.slice(0, -1).map(event => JSON.parse(event) as { model: string; choices: Array<{ delta: Record<string, unknown> }> });
		expect(parsed.map(chunk => chunk.model)).toEqual(['opencode-work/glm', 'opencode-work/glm', 'opencode-work/glm']);
		expect(parsed[1].choices[0].delta).toEqual(events[1].choices[0].delta);
		expect(parsed[2].choices[0].delta).toEqual(events[2].choices[0].delta);
	});

	it('sends the upstream body and headers the spec lists', async () => {
		upstreamHandler = (_request, response) => { startSse(response); response.end('data: [DONE]\n\n'); };
		await (await post(
			{ model: 'opencode-work/glm', stream: true, messages: [{ role: 'user', content: 'hi' }], acp: { chatId: 'ignored', cwd: '/w' }, temperature: 0.2 },
			{ 'x-chat-id': 'chat-1', 'x-acp-cwd': '/other', Cookie: 'secret=1' },
		)).text();
		expect(seen!.body).toEqual({ model: 'glm', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }], temperature: 0.2 });
		expect(seen!.headers.authorization).toBe('Bearer k');
		expect(seen!.headers['content-type']).toBe('application/json');
		expect(seen!.headers.accept).toBe('text/event-stream');
		expect(seen!.headers['user-agent']).toBe('acp-hub/9.9.9');
		expect(seen!.headers['x-opencode-session']).toBe('chat-1');
		expect(seen!.headers['x-chat-id']).toBeUndefined();
		expect(seen!.headers['x-acp-cwd']).toBeUndefined();
		expect(seen!.headers.cookie).toBeUndefined();
	});

	it('records usage once from the final chunk, and drops the usage chunk the client did not ask for', async () => {
		upstreamHandler = (_request, response) => {
			startSse(response);
			response.write(sse({ model: 'glm', choices: [{ index: 0, delta: { content: 'hi' } }] }));
			response.write(sse({ model: 'glm', choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } }));
			response.end('data: [DONE]\n\n');
		};
		const text = await (await post({ model: 'opencode-work/glm', stream: true, messages: [], acp: { cwd: '/w' } })).text();
		expect(text).not.toContain('"choices":[]');
		expect(text).toContain('[DONE]');
		expect(recordTurn).toHaveBeenCalledTimes(1);
		expect(recordTurn).toHaveBeenCalledWith('opencode-work', expect.objectContaining({ inputTokens: 7, cachedReadTokens: 3, outputTokens: 4, totalTokens: 14 }), '/w');
	});

	it('keeps the usage chunk when the client asked for it, and takes the workspace from x-acp-cwd', async () => {
		upstreamHandler = (_request, response) => {
			startSse(response);
			response.write(sse({ model: 'glm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
			response.end('data: [DONE]\n\n');
		};
		const text = await (await post({ model: 'opencode-work/glm', stream: true, stream_options: { include_usage: true }, messages: [] }, { 'x-acp-cwd': '/h' })).text();
		expect(text).toContain('"choices":[]');
		expect(recordTurn).toHaveBeenCalledWith('opencode-work', expect.anything(), '/h');
	});

	it('records nothing when the reply has no usage', async () => {
		upstreamHandler = (_request, response) => {
			startSse(response);
			response.write(sse({ model: 'glm', choices: [{ index: 0, delta: { content: 'hi' } }] }));
			response.end('data: [DONE]\n\n');
		};
		await (await post({ model: 'opencode-work/glm', stream: true, messages: [] })).text();
		expect(recordTurn).not.toHaveBeenCalled();
	});

	it('answers unstreamed replies with the model rewritten and usage recorded', async () => {
		upstreamHandler = (_request, response) => {
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ model: 'glm', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
		};
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(200);
		expect(await reply.json()).toMatchObject({ model: 'opencode-work/glm', choices: [{ message: { content: 'ok' } }] });
		expect(seen!.headers.accept).toBe('application/json');
		expect(seen!.body.stream_options).toBeUndefined();
		expect(recordTurn).toHaveBeenCalledTimes(1);
		expect(recordTurn).toHaveBeenCalledWith('opencode-work', expect.objectContaining({ inputTokens: 5, outputTokens: 2 }), undefined);
	});

	it('answers 401 when the provider has no key', async () => {
		call = undefined;
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(401);
		expect(await reply.json()).toEqual({ error: { message: 'The provider OpenCode Go · work has no API key; add one on the control page.', type: 'invalid_request_error', code: 'invalid_api_key', param: null } });
		expect(seen).toBeUndefined();
	});

	it('passes the upstream status and message, with the key redacted', async () => {
		call = { baseUrl: upstreamUrl, key: 'k-secret', headers: {}, fetch: globalThis.fetch };
		upstreamHandler = (_request, response) => {
			response.writeHead(401, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ error: { message: 'bad key Bearer k-secret' } }));
		};
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(401);
		const body = await reply.json() as { error: { message: string; type: string; code: string } };
		expect(body.error).toMatchObject({ message: 'bad key Bearer ***', type: 'invalid_request_error', code: 'provider_error' });
		expect(logs.join('\n')).not.toContain('k-secret');
	});

	it('redacts the key from an unreadable upstream error body too', async () => {
		call = { baseUrl: upstreamUrl, key: 'k-secret', headers: {}, fetch: globalThis.fetch };
		upstreamHandler = (_request, response) => { response.writeHead(500); response.end('boom k-secret'); };
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(500);
		const body = await reply.json() as { error: { message: string; type: string } };
		expect(body.error.message).toContain('boom ***');
		expect(body.error.type).toBe('server_error');
		expect(JSON.stringify(body)).not.toContain('k-secret');
		expect(logs.join('\n')).not.toContain('k-secret');
	});

	it('uses the adapter mapError when it answers', async () => {
		adapterOverride = { mapError: (status, body) => (status === 403 && (body as { type?: string }).type === 'EntitlementError' ? { status: 403, message: 'No plan for this model', type: 'invalid_request_error', code: 'entitlement' } : undefined) };
		upstreamHandler = (_request, response) => {
			response.writeHead(403, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ type: 'EntitlementError' }));
		};
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(403);
		expect(await reply.json()).toEqual({ error: { message: 'No plan for this model', type: 'invalid_request_error', code: 'entitlement', param: null } });
	});

	it('answers 502 when the upstream cannot be reached', async () => {
		const spare = await listen(() => { });
		const closedUrl = spare.url;
		await new Promise<void>(resolve => spare.server.close(() => resolve()));
		baseUrlOverride = closedUrl;
		call = { baseUrl: closedUrl, key: 'k', headers: {}, fetch: globalThis.fetch };
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(502);
		expect(((await reply.json()) as { error: { type: string } }).error.type).toBe('server_error');
	});

	it('answers 504 when the headers do not arrive in time', async () => {
		headersTimeoutMs = 100;
		upstreamHandler = () => new Promise<void>(() => { });
		const reply = await post({ model: 'opencode-work/glm', messages: [] });
		expect(reply.status).toBe(504);
	});

	it('ends a stream that fails after it started with one error event and [DONE]', async () => {
		upstreamHandler = async (request, response) => {
			startSse(response);
			response.write(sse({ model: 'glm', choices: [{ index: 0, delta: { content: 'hi' } }] }));
			await sleep(30);
			request.socket.destroy();
		};
		const text = await (await post({ model: 'opencode-work/glm', stream: true, messages: [] })).text();
		const events = text.split('\n\n').filter(Boolean);
		expect(events.at(-1)).toBe('data: [DONE]');
		expect(JSON.parse(events.at(-2)!.replace(/^data: /, ''))).toMatchObject({ error: { type: 'server_error', code: 'provider_error', param: null } });
		expect(recordTurn).not.toHaveBeenCalled();
	});

	it('aborts the upstream when the client leaves mid-stream and records no usage', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		upstreamHandler = (_request, response) => {
			startSse(response);
			response.write(sse({ model: 'glm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
			response.write(sse({ model: 'glm', choices: [{ index: 0, delta: { content: 'hi' } }] }));
		};
		const controller = new AbortController();
		const reply = await post({ model: 'opencode-work/glm', stream: true, messages: [] }, {}, controller.signal);
		const reader = reply.body!.getReader();
		await reader.read();
		controller.abort();
		await reader.read().catch(() => undefined);
		await upstreamClosed;
		await sleep(50);
		process.off('unhandledRejection', unhandled);
		expect(unhandled).not.toHaveBeenCalled();
		expect(recordTurn).not.toHaveBeenCalled();
	});
});
