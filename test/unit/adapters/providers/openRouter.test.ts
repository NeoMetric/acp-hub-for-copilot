import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProviderHttpError, type ProviderAdapter, type ProviderCall, type ProviderTurn } from '../../../../src/core/provider';
import { findProviderAdapter } from '../../../../src/core/providers';

const adapter: ProviderAdapter = findProviderAdapter('openrouter')!;
const signal = new AbortController().signal;
const turn: ProviderTurn = { conversationId: 'c1', model: 'm' };

function fixture(name: string): unknown {
	return JSON.parse(readFileSync(join(__dirname, '../../../fixtures/providers', name), 'utf8'));
}

function call(answer: unknown, status = 200, seen: { url?: string; headers?: Record<string, string> } = {}): ProviderCall {
	return {
		baseUrl: 'https://x/v1',
		key: 'secret-key',
		headers: {},
		fetch: (async (url: string, init?: RequestInit) => {
			seen.url = url;
			seen.headers = { ...(init?.headers as Record<string, string>) };
			return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
		}) as unknown as typeof fetch,
	};
}

describe('OpenRouter adapter', () => {
	it('lists text-output models with context, max output, tools, images and efforts', async () => {
		const models = await adapter.listModels(call(fixture('openrouter-models.json')), signal);
		expect(models.map(m => m.id)).toEqual(['anthropic/claude-x', 'meta/llama-y']);
		expect(models[0]).toMatchObject({ name: 'Anthropic: Claude X', contextWindow: 200000, maxOutputTokens: 64000, toolCalling: true, imageInput: true, efforts: ['low', 'medium', 'high'] });
		expect(models[1]).toMatchObject({ contextWindow: 131072, maxOutputTokens: undefined, toolCalling: false, imageInput: false, efforts: [] });
	});

	it('asks {baseUrl}/models', async () => {
		const seen: { url?: string } = {};
		await adapter.listModels(call(fixture('openrouter-models.json'), 200, seen), signal);
		expect(seen.url).toBe('https://x/v1/models');
	});

	it('throws a ProviderHttpError when the list fails', async () => {
		await expect(adapter.listModels(call({ error: { message: 'nope' } }, 500), signal)).rejects.toBeInstanceOf(ProviderHttpError);
	});

	it('checks the key against /key, not the public model list', async () => {
		const seen: { url?: string; headers?: Record<string, string> } = {};
		expect(await adapter.checkKey!(call({ data: {} }, 200, seen), signal)).toEqual({ ok: true });
		expect(seen.url).toBe('https://x/v1/key');
		expect(seen.headers?.Authorization).toBe('Bearer secret-key');
		for (const status of [401, 403]) {
			expect(await adapter.checkKey!(call({ error: { message: 'No auth' } }, status), signal)).toEqual({ ok: false, rejected: true, message: 'No auth' });
		}
		expect(await adapter.checkKey!(call({}, 500), signal)).toEqual({ ok: false, rejected: false, message: 'HTTP 500' });
		const failing: ProviderCall = { ...call({}), fetch: (async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch };
		const result = await adapter.checkKey!(failing, signal);
		expect(result).toMatchObject({ ok: false, rejected: false });
		expect(JSON.stringify(result)).not.toContain('secret-key');
	});

	it('moves reasoning_effort into reasoning.effort unless the body has reasoning', () => {
		expect(adapter.prepareBody!({ model: 'm', reasoning_effort: 'high' }, turn)).toEqual({ model: 'm', reasoning: { effort: 'high' } });
		expect(adapter.prepareBody!({ model: 'm', reasoning_effort: 'high', reasoning: { max_tokens: 9 } }, turn)).toEqual({ model: 'm', reasoning_effort: 'high', reasoning: { max_tokens: 9 } });
		expect(adapter.prepareBody!({ model: 'm' }, turn)).toEqual({ model: 'm' });
	});

	it('sends the attribution title and x-session-id from the conversation id', () => {
		expect(adapter.requestHeaders!(turn)).toEqual({ 'X-Title': 'ACP Hub', 'x-session-id': 'c1' });
	});
});
