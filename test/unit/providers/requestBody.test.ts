import { describe, expect, it } from 'vitest';
import { conversationIdOf, redactKey, upstreamBodyOf, upstreamHeadersOf } from '../../../src/engine/providers/requestBody';

describe('conversationIdOf', () => {
	it('takes x-chat-id, then acp.chatId, then acp.sessionKey', () => {
		expect(conversationIdOf({ header: 'h', acp: { chatId: 'c', sessionKey: 's' }, providerId: 'p', messages: [] })).toBe('h');
		expect(conversationIdOf({ acp: { chatId: 'c', sessionKey: 's' }, providerId: 'p', messages: [] })).toBe('c');
		expect(conversationIdOf({ acp: { sessionKey: 's' }, providerId: 'p', messages: [] })).toBe('s');
	});

	it('derives a stable id from the provider and the first user message', () => {
		const turn1 = [{ role: 'system', content: 'x' }, { role: 'user', content: 'hello' }];
		const turn2 = [...turn1, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'more' }];
		const a = conversationIdOf({ providerId: 'p', messages: turn1 });
		expect(a).toBe(conversationIdOf({ providerId: 'p', messages: turn2 }));
		expect(a).not.toBe(conversationIdOf({ providerId: 'q', messages: turn1 }));
		expect(a).toMatch(/^acp-[0-9a-f]{32}$/);
	});

	it('reads the text parts of an array content and survives odd input', () => {
		const parts = [{ role: 'user', content: [{ type: 'text', text: 'hel' }, { type: 'image_url' }, { type: 'text', text: 'lo' }] }];
		expect(conversationIdOf({ providerId: 'p', messages: parts })).toBe(conversationIdOf({ providerId: 'p', messages: [{ role: 'user', content: 'hello' }] }));
		expect(conversationIdOf({ providerId: 'p', messages: 'nope' })).toMatch(/^acp-[0-9a-f]{32}$/);
		expect(conversationIdOf({ header: '', acp: { chatId: 5 }, providerId: 'p', messages: [] })).toMatch(/^acp-/);
	});
});

describe('upstreamBodyOf', () => {
	it('rewrites the model, drops acp and keeps everything else', () => {
		const body = { model: 'opencode-work/glm', acp: { chatId: 'c' }, n: 2, temperature: 0.2, tools: [{ type: 'function', function: { name: 't' } }], messages: [{ role: 'assistant', content: '', reasoning_content: 'why', tool_calls: [] }] };
		expect(upstreamBodyOf(body, 'glm')).toEqual({ model: 'glm', n: 2, temperature: 0.2, tools: body.tools, messages: body.messages });
	});

	it('makes the acp sections the one system message', () => {
		const out = upstreamBodyOf({ model: 'x', messages: [{ role: 'system', content: 'old' }, { role: 'user', content: 'u' }], acp: { systemPrompt: { sections: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B', kind: 'chat' }] } } }, 'm');
		expect(out.messages).toEqual([{ role: 'system', content: 'A\n\nB' }, { role: 'user', content: 'u' }]);
	});

	it('treats acp.systemGuidance the same when there are no sections', () => {
		const out = upstreamBodyOf({ model: 'x', messages: [{ role: 'system', content: 'old' }, { role: 'user', content: 'u' }], acp: { systemGuidance: 'G' } }, 'm');
		expect(out.messages).toEqual([{ role: 'system', content: 'G' }, { role: 'user', content: 'u' }]);
	});

	it('skips sections without text and leaves the body alone when nothing is left', () => {
		const messages = [{ role: 'system', content: 'old' }, { role: 'user', content: 'u' }];
		const mixed = upstreamBodyOf({ model: 'x', messages, acp: { systemPrompt: { sections: [{ text: 5 }, { text: 'A' }, null, { text: '' }] } } }, 'm');
		expect(mixed.messages).toEqual([{ role: 'system', content: 'A' }, { role: 'user', content: 'u' }]);
		expect(upstreamBodyOf({ model: 'x', messages, acp: { systemPrompt: { sections: [] } } }, 'm').messages).toEqual(messages);
		expect(upstreamBodyOf({ model: 'x', messages, acp: { systemPrompt: { sections: [] }, systemGuidance: 'G' } }, 'm').messages)
			.toEqual([{ role: 'system', content: 'G' }, { role: 'user', content: 'u' }]);
	});

	it('turns usage on for a stream', () => {
		expect(upstreamBodyOf({ model: 'x', stream: true, messages: [] }, 'm').stream_options).toEqual({ include_usage: true });
		expect(upstreamBodyOf({ model: 'x', stream: true, stream_options: { other: 1 }, messages: [] }, 'm').stream_options).toEqual({ other: 1, include_usage: true });
		expect(upstreamBodyOf({ model: 'x', messages: [] }, 'm').stream_options).toBeUndefined();
	});
});

describe('upstreamHeadersOf', () => {
	it('sets the hub headers, then the adapter, then extras that are not reserved or broken', () => {
		const h = upstreamHeadersOf({ key: 'k', stream: true, version: '1.2.3', adapterHeaders: { 'x-opencode-session': 's' }, extra: { 'X-Org': 'acme', AUTHORIZATION: 'evil', 'X-Bad': 'a\nb' } });
		expect(h).toEqual({ Authorization: 'Bearer k', 'Content-Type': 'application/json', Accept: 'text/event-stream', 'User-Agent': 'acp-hub/1.2.3', 'x-opencode-session': 's', 'X-Org': 'acme' });
	});

	it('asks for json when not streaming', () => {
		expect(upstreamHeadersOf({ key: 'k', stream: false, version: '1', adapterHeaders: {}, extra: {} }).Accept).toBe('application/json');
	});
});

describe('redactKey', () => {
	it('redacts the key', () => {
		expect(redactKey('bad key sk-123 given', 'sk-123')).toBe('bad key [redacted] given');
		expect(redactKey('x', undefined)).toBe('x');
	});
});
