import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderAdapter, ProviderModel } from '../../../src/core/provider';
import type { ProviderRecord } from '../../../src/core/providerRecords';
import { closeServers, MOCK_AGENT, mockAdapter, start, type RunningServer } from '../engine/serverHarness';

const MODELS: ProviderModel[] = [
	{ id: 'glm', name: 'GLM', toolCalling: true, imageInput: false, efforts: [] },
];

interface Upstream {
	readonly url: string;
	readonly bodies: Array<Record<string, unknown>>;
	close(): Promise<void>;
}

async function fakeUpstream(): Promise<Upstream> {
	const bodies: Array<Record<string, unknown>> = [];
	const server = http.createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on('data', chunk => chunks.push(chunk));
		request.on('end', () => {
			bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'glm', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		bodies,
		close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
	};
}

function stubAdapter(type: string, idPrefix: string, listModels: ProviderAdapter['listModels'] = async () => MODELS): ProviderAdapter {
	return { type, idPrefix, displayName: type, defaultBaseUrl: 'http://127.0.0.1:9/v1', listModels };
}

const json = async (url: string, init?: RequestInit) => {
	const response = await fetch(url, init);
	return { status: response.status, body: await response.json() as any };
};

describe('server with key-based providers', () => {
	let upstream: Upstream;
	let launches: number;

	beforeEach(async () => {
		upstream = await fakeUpstream();
		launches = 0;
	});
	afterEach(async () => {
		await closeServers();
		await upstream.close();
	});

	const records = (): ProviderRecord[] => [
		{ id: 'opencode-work', type: 'opencode-go', label: 'work', prefix: 'opencode-work', aliases: [], baseUrl: upstream.url },
		{ id: 'openrouter-main', type: 'openrouter', label: 'main', prefix: 'openrouter-main', aliases: [], baseUrl: upstream.url },
	];

	function boot(options: { listModels?: ProviderAdapter['listModels']; listTimeoutMs?: number; keys?: Record<string, string> } = {}): Promise<RunningServer> {
		return start([{
			adapter: mockAdapter(),
			launch: async () => {
				launches++;
				return { entryPath: MOCK_AGENT, installDir: '', storageDir: path.join(os.tmpdir(), 'acp-hub-providers-unused'), workspaceFolder: process.cwd(), settings: {} };
			},
		}], {
			providers: {
				records: records(),
				keys: options.keys ?? { 'opencode-work': 'sk-a', 'openrouter-main': 'sk-b' },
				adapters: [stubAdapter('opencode-go', 'opencode', options.listModels), stubAdapter('openrouter', 'openrouter')],
				listTimeoutMs: options.listTimeoutMs,
			},
		});
	}

	it('lists agent models first, unchanged, then enabled provider models', async () => {
		const server = await boot();
		const { body } = await json(`${server.url}/v1/models`);
		const ids: string[] = body.data.map((model: { id: string }) => model.id);
		const firstProvider = ids.findIndex(id => id.startsWith('opencode-work/'));
		expect(firstProvider).toBeGreaterThan(0);
		expect(ids.slice(0, firstProvider).every(id => id.startsWith('mock/'))).toBe(true);
		expect(ids.slice(firstProvider)).toEqual(['opencode-work/glm', 'openrouter-main/glm']);
	});

	it('finds a provider model by id, including ids with a second slash', async () => {
		const server = await boot({ listModels: async () => [{ id: 'anthropic/claude-x', name: 'Claude X', toolCalling: true, imageInput: false, efforts: [] }] });
		const plain = await json(`${server.url}/v1/models/opencode-work%2Fanthropic%2Fclaude-x`);
		expect(plain.status).toBe(200);
		expect(plain.body.id).toBe('opencode-work/anthropic/claude-x');
		expect((await json(`${server.url}/v1/models/opencode-work/anthropic/claude-x`)).status).toBe(200);
		expect((await json(`${server.url}/v1/models/opencode-work/nope`)).status).toBe(404);
	});

	it('hides a disabled provider and refuses its chats with 404 saying it is disabled', async () => {
		const server = await boot();
		await server.host.writeSetting('agents.opencode-work.enabled', false);
		const { body } = await json(`${server.url}/v1/models`);
		expect(body.data.map((model: { id: string }) => model.id)).not.toContain('opencode-work/glm');
		const chat = await json(`${server.url}/v1/chat/completions`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'opencode-work/glm', messages: [{ role: 'user', content: 'hi' }] }),
		});
		expect(chat.status).toBe(404);
		expect(chat.body.error.code).toBe('model_not_found');
		expect(chat.body.error.message).toBe('The provider of model "opencode-work/glm" is disabled; enable it on the control page.');
		expect(upstream.bodies).toHaveLength(0);
	});

	it('forwards a chat for a provider model, n: 2 included, without touching the agent path', async () => {
		const server = await boot();
		const chat = await json(`${server.url}/v1/chat/completions`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'opencode-work/glm', n: 2, messages: [{ role: 'user', content: 'hi' }] }),
		});
		expect(chat.status).toBe(200);
		expect(chat.body.model).toBe('opencode-work/glm');
		expect(upstream.bodies[0]).toMatchObject({ model: 'glm', n: 2 });
		expect(launches).toBe(0);
	});

	it('keeps answering agent models fast when the provider list hangs', async () => {
		const server = await boot({ listModels: () => new Promise(() => { }), listTimeoutMs: 100 });
		const started = Date.now();
		const { status, body } = await json(`${server.url}/v1/models`);
		expect(status).toBe(200);
		const ids: string[] = body.data.map((model: { id: string }) => model.id);
		expect(ids.some(id => id.startsWith('mock/'))).toBe(true);
		expect(ids).not.toContain('opencode-work/glm');
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it('refreshes providers on POST /v1/models/refresh and names them', async () => {
		const server = await boot();
		const { body } = await json(`${server.url}/v1/models/refresh`, { method: 'POST' });
		expect(body.refreshed).toContain('opencode-work');
		expect(body.refreshed).toContain('mock');
	});

	it('publishes and routes a provider under its prefix, and answers for it by key', async () => {
		const server = await start([{ adapter: mockAdapter() }], {
			providers: {
				records: [{ id: 'opencode-k1', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [], baseUrl: upstream.url }],
				keys: { 'opencode-k1': 'sk-a' },
				adapters: [stubAdapter('opencode-go', 'opencode')],
			},
		});
		const listed = await json(`${server.url}/v1/models`);
		const entry = listed.body.data.find((model: { id: string }) => model.id === 'opencode/glm');
		expect(entry).toMatchObject({ owned_by: 'opencode', acp: { account: 'opencode-k1' } });
		const post = (body: Record<string, unknown>) => json(`${server.url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...body }) });

		expect((await post({ model: 'opencode/glm' })).status).toBe(200);
		expect((await post({ model: 'opencode/glm', acp: { account: 'opencode-k1' } })).status).toBe(200);
		expect((await post({ model: 'opencode/glm', acp: { account: 'opencode-gone' } })).status).toBe(404);
		expect((await json(`${server.url}/v1/models/opencode%2Fglm`)).body.id).toBe('opencode/glm');
		expect(upstream.bodies).toHaveLength(2);
	});

	it('leaves agent behaviour unchanged with no providers configured', async () => {
		const server = await start();
		const { body } = await json(`${server.url}/v1/models`);
		expect(body.data.length).toBeGreaterThan(0);
		expect(body.data.every((model: { id: string }) => model.id.startsWith('mock/'))).toBe(true);
		const chat = await json(`${server.url}/v1/chat/completions`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'opencode-work/glm', messages: [{ role: 'user', content: 'hi' }] }),
		});
		expect(chat.status).toBe(404);
		expect(chat.body.error.message).toContain('Unknown agent "opencode-work"');
	});
});
