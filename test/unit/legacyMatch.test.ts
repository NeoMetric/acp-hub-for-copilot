/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { anchorKeyOfMessage, rawFingerprintOf } from '../../src/engine/chat/anchors';
import { legacyAgreement, upgradeV2 } from '../../src/engine/chat/legacyMatch';
import { shortHash, type SavedSession } from '../../src/engine/chat/sessionStore';
import type { ChatMessage } from '../../src/engine/model/chat';

const system: ChatMessage = { role: 'system', parts: [{ type: 'text', text: 'rules' }] };
const user = (text: string): ChatMessage => ({ role: 'user', parts: [{ type: 'text', text }] });
const reply = (text: string): ChatMessage => ({ role: 'assistant', parts: [{ type: 'text', text }] });

/** How version 2 fingerprinted a message with no tags in it, frozen here: role number, text, images, calls. */
function v2Hash(message: ChatMessage): string {
	if (message.role === 'system') {
		return shortHash('3:system');
	}
	const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
	return shortHash(`${message.role === 'user' ? 1 : 2}:${text}::`);
}

/** A version 2 entry saved at the start of the turn that ends in the user's message `turn`, with a checkpoint after each reply. */
function v2Entry(messages: readonly ChatMessage[]): SavedSession & { readonly history: readonly string[] } {
	const replies = messages.flatMap((message, index) => message.role === 'assistant' ? [index] : []);
	return {
		version: 2, key: 'chat', sessionId: 's1', cwd: '/work', toolsHash: 't', guidanceHash: 'g', promptHash: 'p', savedAt: 1,
		history: messages.map(v2Hash),
		checkpoints: [...replies, messages.length].map((at, index) => ({ messages: at + 1, messageId: `s1-m${index + 1}`, fingerprint: `f${index + 1}`, occurrence: 1 })),
	};
}

const saved = [system, user('q1'), reply('a1'), user('q2'), reply('a2'), user('q3')];

describe('matching a version 2 entry', () => {
	it('agrees through the whole history when every reply is in place, whatever the user messages say now', () => {
		const request = [system, user('q1, rewrapped'), reply('a1'), user('q2'), reply('a2'), user('q3'), reply('a3'), user('q4')];
		expect(legacyAgreement(v2Entry(saved), request, request.length)).toBe(saved.length);
	});

	it('stops agreeing at the first reply that changed', () => {
		const request = [system, user('q1'), reply('a1'), user('q2'), reply('a2, other'), user('q3')];
		expect(legacyAgreement(v2Entry(saved), request, request.length)).toBe(4);
	});

	it('agrees only as far as a shorter request reaches', () => {
		const request = [system, user('q1'), reply('a1'), user('q2, edited')];
		expect(legacyAgreement(v2Entry(saved), request, request.length)).toBe(4);
	});
});

describe('upgrading a version 2 entry', () => {
	it('takes the request\'s replies as anchors, counts them for each checkpoint, and keeps what follows the last as the tail', () => {
		const request = [system, user('q1'), reply('a1'), user('q2'), reply('a2'), user('q3'), reply('a3'), user('q4')];
		const upgraded = upgradeV2(v2Entry(saved), request, saved.length + 1);
		const key = (message: ChatMessage) => shortHash(anchorKeyOfMessage(message) ?? '');
		expect(upgraded.version).toBe(3);
		expect(upgraded.history).toBeUndefined();
		expect(upgraded.anchors).toEqual([{ key: key(reply('a1')) }, { key: key(reply('a2')) }, { key: key(reply('a3')) }]);
		expect(upgraded.tail).toEqual([]);
		expect(upgraded.checkpoints?.map(checkpoint => checkpoint.anchors)).toEqual([1, 2, 3]);
	});

	it('keeps the messages after the last reply as the tail, and drops the checkpoints past the bound', () => {
		const request = [system, user('q1'), reply('a1'), user('q2'), reply('a2'), user('q3, edited')];
		const upgraded = upgradeV2(v2Entry(saved), request, 4);
		expect(upgraded.anchors).toHaveLength(1);
		expect(upgraded.tail).toEqual([rawFingerprintOf(user('q2'))]);
		expect(upgraded.checkpoints?.map(checkpoint => checkpoint.messages)).toEqual([3]);
	});
});
