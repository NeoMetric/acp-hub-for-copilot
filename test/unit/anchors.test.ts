/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { anchorKeyOfMessage, anchorKeyOfResponse, matchAnchors, rawFingerprintOf, takeTail, type AnchorRecord } from '../../src/engine/chat/anchors';
import { shortHash } from '../../src/engine/chat/sessionStore';
import type { ChatMessage } from '../../src/engine/model/chat';

const user = (text: string): ChatMessage => ({ role: 'user', parts: [{ type: 'text', text }] });
const reply = (text: string): ChatMessage => ({ role: 'assistant', parts: [{ type: 'text', text }] });
const anchor = (text: string, partial = false): AnchorRecord => ({ key: shortHash(anchorKeyOfResponse(text, []) ?? ''), ...(partial ? { partial: true as const } : {}) });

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
		expect(matchAnchors([anchor('a'), anchor('b', true), anchor('c')], messages)).toEqual({ held: 3, complete: true, position: 4 });
	});

	it('stops at the first missing anchor', () => {
		expect(matchAnchors([anchor('a'), anchor('b'), anchor('c')], messages)).toEqual({ held: 1, complete: false, position: 2 });
	});

	it('continues past another model\'s reply with the same text', () => {
		const withOther = [user('q1'), reply('a'), user('q2'), reply('a'), user('q3'), reply('b'), user('q4')];
		expect(matchAnchors([anchor('a'), anchor('b')], withOther)).toEqual({ held: 2, complete: true, position: 6 });
	});

	it('holds nothing of a session with no anchors, and misses nothing', () => {
		expect(matchAnchors([], messages)).toEqual({ held: 0, complete: true, position: 0 });
	});
});

describe('the tail after the last anchor', () => {
	const messages = [user('q1'), reply('a'), user('q2'), user('q3')];
	const tail = [rawFingerprintOf(user('q2'))];

	it('takes the tail and starts after it', () => {
		expect(takeTail(tail, messages, 2, 0)).toBe(3);
	});

	it('reads a request that adds nothing as a rewrite', () => {
		expect(takeTail(tail, messages.slice(0, 3), 2, 0)).toBeUndefined();
	});

	it('reads a changed message in the tail as a rewrite', () => {
		expect(takeTail([rawFingerprintOf(user('q2, before the edit'))], messages, 2, 0)).toBeUndefined();
	});

	it('leaves transient messages out of the tail comparison', () => {
		const reminder = user('reminder');
		expect(takeTail([...tail], [...messages.slice(0, 3), user('q3'), reminder], 2, 1)).toBe(3);
		expect(takeTail([...tail], [...messages.slice(0, 3), reminder], 2, 1)).toBeUndefined();
	});
});
