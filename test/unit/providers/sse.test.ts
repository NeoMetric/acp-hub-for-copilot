import { describe, expect, it } from 'vitest';
import { rewriteDataLine, rewriteReply, SseLineReader } from '../../../src/engine/providers/sse';

describe('SseLineReader', () => {
	it('assembles lines cut across chunks and splits several per chunk, CRLF or LF', () => {
		const r = new SseLineReader();
		expect(r.push('data: {"a"')).toEqual([]);
		expect(r.push(':1}\r\n\r\ndata: {"b":2}\n\ndata: [DO')).toEqual(['data: {"a":1}', '', 'data: {"b":2}', '']);
		expect(r.push('NE]\n')).toEqual(['data: [DONE]']);
		expect(r.end()).toEqual([]);
	});

	it('does not make an extra empty line when a CRLF is split between the two characters', () => {
		const r = new SseLineReader();
		expect(r.push('data: a\r')).toEqual([]);
		expect(r.push('\ndata: b\r\n')).toEqual(['data: a', 'data: b']);
		expect(r.push('\r')).toEqual([]);
		expect(r.push('\n')).toEqual(['']);
		expect(r.end()).toEqual([]);
	});

	it('flushes an unterminated last line on end', () => {
		const r = new SseLineReader();
		r.push('data: tail');
		expect(r.end()).toEqual(['data: tail']);
		expect(r.end()).toEqual([]);
	});
});

describe('rewriteDataLine', () => {
	it('rewrites the model and captures usage', () => {
		const res = rewriteDataLine('data: {"model":"glm","choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":1}}', 'opencode-work/glm', true);
		expect(JSON.parse(res.line!.slice(6))).toMatchObject({ model: 'opencode-work/glm', choices: [{ delta: { content: 'hi' } }], usage: { prompt_tokens: 1 } });
		expect(res.usage).toEqual({ prompt_tokens: 1 });
	});

	it('drops a usage-only chunk the client did not ask for, but still captures it', () => {
		const res = rewriteDataLine('data: {"model":"g","choices":[],"usage":{"prompt_tokens":1}}', 'p/g', false);
		expect(res.line).toBeUndefined();
		expect(res.usage).toEqual({ prompt_tokens: 1 });
	});

	it('keeps a chunk that still has choices even when usage is not wanted', () => {
		const res = rewriteDataLine('data: {"model":"g","choices":[{"delta":{}}],"usage":{"prompt_tokens":1}}', 'p/g', false);
		expect(JSON.parse(res.line!.slice(6)).model).toBe('p/g');
		expect(res.usage).toEqual({ prompt_tokens: 1 });
	});

	it('passes [DONE], comments, blank and unparsable lines unchanged', () => {
		for (const line of ['data: [DONE]', ': ping', '', 'data: not json', 'event: x']) {
			expect(rewriteDataLine(line, 'p/g', true).line).toBe(line);
		}
	});
});

describe('rewriteReply', () => {
	it('rewrites an unstreamed reply', () => {
		expect(rewriteReply({ model: 'g', usage: { prompt_tokens: 2 } }, 'p/g')).toEqual({ reply: { model: 'p/g', usage: { prompt_tokens: 2 } }, usage: { prompt_tokens: 2 } });
	});

	it('leaves a non-object reply alone', () => {
		expect(rewriteReply('x', 'p/g')).toEqual({ reply: 'x' });
	});
});
