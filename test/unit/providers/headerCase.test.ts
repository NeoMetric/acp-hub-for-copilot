import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ProviderCall } from '../../../src/core/provider';
import { openCodeGoBehaviour } from '../../../src/adapters/providers/opencodeGo';
import { openRouterBehaviour } from '../../../src/adapters/providers/openRouter';
import { upstreamHeadersOf } from '../../../src/engine/providers/requestBody';

function recordingCall(headers: Record<string, string>): { call: ProviderCall; sent: () => Headers } {
	let sent = new Headers();
	const fetcher = (async (_url: string, init?: RequestInit) => {
		sent = new Headers(init?.headers);
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	}) as unknown as typeof fetch;
	return { call: { baseUrl: 'https://example.test/v1', key: 'k', headers, fetch: fetcher }, sent: () => sent };
}

describe('upstream header layering is case-insensitive', () => {
	const base = { key: 'k', stream: true, version: '1.0.0' };

	it('lets a lowercase extra header replace an adapter and a hub header', () => {
		const headers = upstreamHeadersOf({
			...base,
			adapterHeaders: { 'X-Title': 'ACP Hub', 'X-OPENCODE-SESSION': 'a' },
			extra: { 'x-title': 'Mine', 'user-agent': 'custom', accept: 'application/json', 'x-opencode-session': 'b' },
		});
		const sent = new Headers(headers);
		expect(sent.get('x-title')).toBe('Mine');
		expect(sent.get('user-agent')).toBe('custom');
		expect(sent.get('accept')).toBe('application/json');
		expect(sent.get('x-opencode-session')).toBe('b');
	});

	it('lets a lowercase adapter header replace a hub header', () => {
		const headers = upstreamHeadersOf({ ...base, adapterHeaders: { accept: 'application/json' }, extra: {} });
		expect(new Headers(headers).get('accept')).toBe('application/json');
	});

	it('does not join the configured headers with the fixed ones on a model list', async () => {
		for (const behaviour of [openCodeGoBehaviour, openRouterBehaviour]) {
			const { call, sent } = recordingCall({ accept: 'text/event-stream', authorization: 'Bearer other', 'x-keep': '1' });
			await behaviour.listModels(call, new AbortController().signal);
			expect(sent().get('accept')).toBe('application/json');
			expect(sent().get('authorization')).toBe('Bearer k');
			expect(sent().get('x-keep')).toBe('1');
		}
	});
});

describe('OpenRouter session header', () => {
	it('sends a short stable form for a conversation id over 256 characters', () => {
		const long = 'c'.repeat(300);
		const headers = openRouterBehaviour.requestHeaders!({ conversationId: long, model: 'm' });
		const expected = `acp-${createHash('sha256').update(long).digest('hex').slice(0, 32)}`;
		expect(headers['x-session-id']).toBe(expected);
		expect(openRouterBehaviour.requestHeaders!({ conversationId: long, model: 'm' })['x-session-id']).toBe(expected);
	});

	it('keeps a conversation id of 256 characters or fewer', () => {
		const id = 'c'.repeat(256);
		expect(openRouterBehaviour.requestHeaders!({ conversationId: id, model: 'm' })['x-session-id']).toBe(id);
	});
});
