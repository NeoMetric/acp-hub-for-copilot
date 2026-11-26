import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProviderHttpError, type ProviderAdapter, type ProviderCall } from '../../../../src/core/provider';
import { findProviderAdapter } from '../../../../src/core/providers';

const adapter: ProviderAdapter = findProviderAdapter('opencode-go')!;
const signal = new AbortController().signal;

function fixture(name: string): unknown {
	return JSON.parse(readFileSync(join(__dirname, '../../../fixtures/providers', name), 'utf8'));
}

function call(answer: unknown, status = 200, seen: { url?: string; headers?: Record<string, string> } = {}): ProviderCall {
	return {
		baseUrl: 'https://x/v1',
		key: 'k',
		headers: {},
		fetch: (async (url: string, init?: RequestInit) => {
			seen.url = url;
			seen.headers = { ...(init?.headers as Record<string, string>) };
			return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
		}) as unknown as typeof fetch,
	};
}

describe('OpenCode Go adapter', () => {
	it('lists chat models only, with limits, tools, images and efforts', async () => {
		const models = await adapter.listModels(call(fixture('opencode-models.json')), signal);
		expect(models.map(m => m.id)).toEqual(['glm-5.3', 'bare-model']);
		expect(models[0]).toMatchObject({ name: 'GLM-5.3', contextWindow: 200000, maxOutputTokens: 32000, toolCalling: true, imageInput: true, efforts: ['low', 'medium', 'high'], family: 'glm' });
		expect(models[1]).toMatchObject({ name: 'bare-model', contextWindow: undefined, toolCalling: true, imageInput: false, efforts: [] });
	});

	it('asks {baseUrl}/models with the key', async () => {
		const seen: { url?: string; headers?: Record<string, string> } = {};
		await adapter.listModels(call(fixture('opencode-models.json'), 200, seen), signal);
		expect(seen.url).toBe('https://x/v1/models');
		expect(seen.headers?.authorization ?? seen.headers?.Authorization).toBe('Bearer k');
	});

	it('throws a ProviderHttpError when the list fails', async () => {
		await expect(adapter.listModels(call({ error: { message: 'nope' } }, 401), signal)).rejects.toBeInstanceOf(ProviderHttpError);
	});

	it('sends x-opencode-session from the conversation id', () => {
		expect(adapter.requestHeaders!({ conversationId: 'c1', model: 'm' })).toEqual({ 'x-opencode-session': 'c1' });
	});

	it('maps the usage meters to 5-hour, Weekly and Monthly', async () => {
		const seen: { url?: string } = {};
		const reading = await adapter.readMeters!(call(fixture('opencode-usage.json'), 200, seen), signal);
		expect(seen.url).toBe('https://x/v1/usage');
		expect(reading?.windows.map(w => [w.label, w.usedPercent])).toEqual([['5-hour', 30], ['Weekly', 100], ['Monthly', 50]]);
		expect(reading?.windows[0].resets).toBeTypeOf('string');
	});

	it('keeps the EntitlementError message on a 403', () => {
		expect(adapter.mapError!(403, { type: 'error', error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } }))
			.toEqual({ status: 403, message: 'OpenCode Go subscription required.', type: 'invalid_request_error', code: 'entitlement' });
		expect(adapter.mapError!(403, { error: { type: 'Other', message: 'x' } })).toBeUndefined();
	});
});
