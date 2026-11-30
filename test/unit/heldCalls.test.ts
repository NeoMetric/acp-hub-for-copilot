import { describe, expect, it, vi } from 'vitest';
import { resolveToolResults } from '../../src/engine/chat/heldCalls';
import type { ActiveTurn } from '../../src/engine/chat/types';
import type { ChatMessage, Part } from '../../src/engine/model/chat';

const message = (role: ChatMessage['role'], ...parts: Array<string | Part>): ChatMessage => ({
	role,
	parts: parts.map(part => typeof part === 'string' ? { type: 'text', text: part } : part),
});

const CALL = 'acp-hub-0a1b2c3d-claude-1';

/** Settles the pending call the agent made with the messages of a request, and returns what the agent received. */
function received(messages: readonly ChatMessage[]): readonly Part[] {
	let parts: readonly Part[] = [];
	const turn = { pending: new Map([[CALL, { resolve: (content: readonly Part[]) => { parts = content; }, reject: vi.fn() }]]), streaming: false } as unknown as ActiveTurn;
	resolveToolResults(turn, messages, vi.fn());
	return parts;
}

const texts = (parts: readonly Part[]): string[] => parts.flatMap(part => part.type === 'text' ? [part.text] : []);

const call = message('assistant', { type: 'tool-call', callId: CALL, name: 'skill', input: {} });
const result = (text: string): ChatMessage => message('user', { type: 'tool-result', callId: CALL, content: [{ type: 'text', text }] });

describe('tool result continuation', () => {
	it('delivers text that comes with the result once, even when the result already holds it', () => {
		for (const alreadyIncluded of [false, true]) {
			const context = '<skill-context name="test">instructions</skill-context>';
			expect(texts(received([message('user', 'go'), call, result(alreadyIncluded ? context : 'loaded'), message('user', context)])).filter(text => text === context)).toHaveLength(1);
		}
	});

	it('appends text after a single result to that result', () => {
		expect(texts(received([message('user', 'go'), call, result('loaded'), message('user', 'use it well')]))).toEqual(['loaded', 'use it well']);
	});

	it('appends a message typed while tools ran to the last result instead of ending the turn', () => {
		expect(texts(received([message('user', 'go'), call, result('done'), message('user', '  also check the tests  ')]))).toEqual(['done', 'also check the tests']);
	});

	it('appends a notice and the calls the client made for it to the last result', () => {
		const notice = message('user', '<system_notification>\nAgent "helper" finished.\n</system_notification>');
		const clientCall = message('assistant', { type: 'tool-call', callId: 'host-read-1', name: 'read_agent', input: { id: 'a1' } });
		const clientResult = message('user', { type: 'tool-result', callId: 'host-read-1', content: [{ type: 'text', text: 'Report: all done' }] });
		expect(texts(received([message('user', 'go'), call, result('42'), notice, clientCall, clientResult]))).toEqual([
			'42',
			'<system_notification>\nAgent "helper" finished.\n</system_notification>',
			'The host called read_agent {"id":"a1"} for you after that notice:\nReport: all done',
		]);
	});
});
