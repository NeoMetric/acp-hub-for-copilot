/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { anchorKeyOfMessage, anchorKeyOfResponse, appendAnchor, matchAnchors, matchLeading, rawFingerprintOf, recordTaken, takeTail, type AnchorRecord } from '../../src/engine/chat/anchors';
import { shortHash } from '../../src/engine/chat/sessionStore';
import type { ChatMessage } from '../../src/engine/model/chat';

const user = (text: string): ChatMessage => ({ role: 'user', parts: [{ type: 'text', text }] });
const reply = (text: string): ChatMessage => ({ role: 'assistant', parts: [{ type: 'text', text }] });
const anchor = (text: string, partial = false): AnchorRecord => ({ key: shortHash(anchorKeyOfResponse(text, []) ?? ''), ...(partial ? { partial: true as const } : {}) });
/** The anchors without what came before each, for tests about which replies were recorded. */
const bare = (anchors: readonly AnchorRecord[]): AnchorRecord[] => anchors.map(({ key, partial }) => ({ key, ...(partial ? { partial } : {}) }));

describe('anchor keys', () => {
	it('keys a response with calls by its ids and one without by its text', () => {
		expect(anchorKeyOfResponse('a b', [])).toBe(anchorKeyOfResponse('ab\n', []));
		expect(anchorKeyOfResponse('a b', [])).not.toBe(anchorKeyOfResponse('a c', []));
		expect(anchorKeyOfResponse('Let me look.', ['acp-hub-1', 'acp-hub-2'])).toBe('calls:acp-hub-1,acp-hub-2');
		expect(anchorKeyOfResponse(' \n', [])).toBeUndefined();
	});

	it('keys an assistant message the way its response was keyed, and nothing else', () => {
		const call: ChatMessage = { role: 'assistant', parts: [{ type: 'text', text: 'Let me look.' }, { type: 'tool-call', callId: 'acp-hub-1', name: 'read', input: {} }] };
		expect(anchorKeyOfMessage(call)).toBe(anchorKeyOfResponse('Let me look.', ['acp-hub-1']));
		expect(anchorKeyOfMessage(reply('Done.'))).toBe(anchorKeyOfResponse('Done.', []));
		expect(anchorKeyOfMessage(user('Done.'))).toBeUndefined();
	});

	it('fingerprints a message raw, and a system message by its role alone', () => {
		expect(rawFingerprintOf(user('<system_reminder>a</system_reminder>hi'))).not.toBe(rawFingerprintOf(user('<system_reminder>b</system_reminder>hi')));
		expect(rawFingerprintOf({ role: 'system', parts: [{ type: 'text', text: 'C:\\work' }] })).toBe(rawFingerprintOf({ role: 'system', parts: [{ type: 'text', text: 'c:\\work' }] }));
	});
});

describe('matching anchors', () => {
	const messages = [user('q1'), reply('a'), user('q2'), reply('c'), user('q3')];

	it('finds every anchor in order, skipping a dropped partial', () => {
		expect(matchAnchors([anchor('a'), anchor('b', true), anchor('c')], messages)).toEqual({ held: 3, complete: true, position: 4, end: 4 });
	});

	it('stops at the first missing anchor', () => {
		expect(matchAnchors([anchor('a'), anchor('b'), anchor('c')], messages)).toEqual({ held: 1, complete: false, position: 2, end: 2 });
	});

	it('continues past another model\'s reply with the same text', () => {
		const withOther = [user('q1'), reply('a'), user('q2'), reply('a'), user('q3'), reply('b'), user('q4')];
		expect(matchAnchors([anchor('a'), anchor('b')], withOther)).toEqual({ held: 2, complete: true, position: 6, end: 6 });
	});

	it('holds nothing of a session with no anchors, and misses nothing', () => {
		expect(matchAnchors([], messages)).toEqual({ held: 0, complete: true, position: 0, end: 0 });
	});

	it('places the tail after the last whole anchor, since a partial one sits inside it', () => {
		expect(matchAnchors([anchor('a'), anchor('c', true)], messages)).toEqual({ held: 2, complete: true, position: 2, end: 4 });
	});
});

describe('recording anchors', () => {
	it('starts the tail afresh after a whole anchor, and marks a partial one inside it', () => {
		const state = { anchors: [] as AnchorRecord[], tail: ['x'] };
		appendAnchor(state, anchorKeyOfResponse('half', []), true);
		expect(bare(state.anchors)).toEqual([anchor('half', true)]);
		expect(state.tail).toEqual(['x', `~${anchor('half').key}`]);
		appendAnchor(state, anchorKeyOfResponse('whole', []), false);
		expect(state.tail).toEqual([]);
		appendAnchor(state, undefined, false);
		expect(state.anchors).toHaveLength(2);
	});

	it('takes the replies of a transcript as anchors and the rest of what it took as the tail', () => {
		const messages = [user('q1'), reply('a'), user('q2'), reply('b'), user('q3')];
		const state = { anchors: [] as AnchorRecord[], tail: [] as string[] };
		recordTaken(state, messages, 0, 5, { from: 0, to: 4 });
		expect(bare(state.anchors)).toEqual([anchor('a'), anchor('b')]);
		expect(state.tail).toEqual([rawFingerprintOf(user('q3'))]);
	});

	it('makes a partial reply whole when a transcript hands it to the session again', () => {
		const messages = [user('q1'), reply('a'), user('q2'), reply('half'), user('q3')];
		const state = { anchors: [anchor('a'), anchor('half', true)], tail: [] as string[] };
		recordTaken(state, messages, 2, 5, { from: 2, to: 4 });
		expect(state.anchors).toEqual([anchor('a'), anchor('half')]);
		expect(state.tail).toEqual([rawFingerprintOf(user('q3'))]);
	});

	it('adds every message it took to the tail when no transcript held them', () => {
		const messages = [user('q1'), reply('a'), user('q2')];
		const state = { anchors: [anchor('a')], tail: [rawFingerprintOf(user('q2'))] };
		recordTaken(state, [...messages, user('q3')], 3, 4);
		expect(state.anchors).toEqual([anchor('a')]);
		expect(state.tail).toEqual([rawFingerprintOf(user('q2')), rawFingerprintOf(user('q3'))]);
	});
});

describe('matching another chat\'s anchors', () => {
	it('holds each reply to the messages before it', () => {
		const messages = [user('q1'), reply('a'), user('q2'), reply('b'), user('q3')];
		const state = { anchors: [] as AnchorRecord[], tail: [] as string[] };
		recordTaken(state, messages, 0, 5, { from: 0, to: 4 });
		expect(matchLeading(state.anchors, messages)).toMatchObject({ complete: true, held: 2 });
		expect(matchLeading(state.anchors, [user('q1'), reply('a'), user('q2, another chat'), reply('b'), user('q3')])).toMatchObject({ complete: false, held: 1 });
	});

	it('does not hold a reply to what came before a partial reply the copy dropped', () => {
		const state = { anchors: [] as AnchorRecord[], tail: [rawFingerprintOf(user('q1'))] };
		appendAnchor(state, anchorKeyOfResponse('a', []), false);
		state.tail.push(rawFingerprintOf(user('q2')));
		appendAnchor(state, anchorKeyOfResponse('half', []), true);
		state.tail.push(rawFingerprintOf(user('q3')));
		appendAnchor(state, anchorKeyOfResponse('b', []), false);
		expect(matchLeading(state.anchors, [user('q1'), reply('a'), user('q2'), user('q3'), reply('b'), user('q4')])).toMatchObject({ complete: true, held: 3 });
	});
});

describe('the tail after the last anchor', () => {
	const messages = [user('q1'), reply('a'), user('q2'), user('q3')];
	const tail = [rawFingerprintOf(user('q2'))];

	it('takes the tail and starts after it', () => {
		expect(takeTail(tail, messages, 2, 0)).toBe(3);
	});

	it('starts at the end of a request that adds nothing, which the caller reads as a rewrite', () => {
		expect(takeTail(tail, messages.slice(0, 3), 2, 0)).toBe(3);
	});

	it('reads a changed message in the tail as a rewrite', () => {
		expect(takeTail([rawFingerprintOf(user('q2, before the edit'))], messages, 2, 0)).toBeUndefined();
	});

	it('passes over a partial reply in the tail whether the client kept it or not', () => {
		const partial = `~${anchor('half').key}`;
		expect(takeTail([...tail, partial], [...messages.slice(0, 3), reply('half'), user('q3')], 2, 0)).toBe(4);
		expect(takeTail([...tail, partial], messages, 2, 0)).toBe(3);
	});

	it('starts at tool results the client rewrote after it stopped waiting for them', () => {
		const result: ChatMessage = { role: 'user', parts: [{ type: 'tool-result', callId: 'acp-hub-1', content: [{ type: 'text', text: 'one' }] }] };
		const state = { anchors: [] as AnchorRecord[], tail: [] as string[] };
		recordTaken(state, [result], 0, 1);
		const rewritten = [user('q1'), reply('a'), user('the result came late: one'), user('continue')];
		expect(takeTail(state.tail, rewritten, 2, 0)).toBe(2);
	});

	it('reads a changed message as a rewrite even when tool results follow it', () => {
		const result: ChatMessage = { role: 'user', parts: [{ type: 'tool-result', callId: 'acp-hub-1', content: [] }] };
		const state = { anchors: [] as AnchorRecord[], tail: [] as string[] };
		recordTaken(state, [user('q2'), result], 0, 2);
		expect(takeTail(state.tail, [user('q1'), reply('a'), user('q2, edited'), result, user('q3')], 2, 0)).toBeUndefined();
	});

	it('leaves transient messages out of the tail comparison', () => {
		const reminder = user('reminder');
		expect(takeTail([...tail], [...messages.slice(0, 3), user('q3'), reminder], 2, 1)).toBe(3);
		expect(takeTail([...tail], [...messages.slice(0, 3), reminder], 2, 1)).toBe(3);
	});
});
