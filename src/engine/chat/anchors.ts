/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import type { ChatMessage, Part } from '../model/chat';
import { imageFingerprint, textOf } from './messages';
import { shortHash } from './sessionFingerprint';

/**
 * One assistant message the session holds: a reply the engine streamed, or one it handed
 * the session in a transcript. A client sends the engine's outputs back unchanged, so the
 * request still holding them in order is how a chat is recognised; the client's own text
 * is never compared. `key` is the short hash of the message's anchor key.
 */
export interface AnchorRecord {
	readonly key: string;
	/** A reply cut short (stopped, or failed after some text); a client may drop it, which is no rewrite. */
	readonly partial?: true;
}

/**
 * The key of one response: the ids of the calls it handed over, or else its text. The text
 * is hashed without its whitespace, so a client that joins its parts or trims them sends a
 * message with the same key. A response that said and called nothing has none.
 */
export function anchorKeyOfResponse(text: string, callIds: readonly string[]): string | undefined {
	if (callIds.length > 0) {
		return `calls:${callIds.join(',')}`;
	}
	const bare = text.replace(/\s+/g, '');
	return bare.length > 0 ? `text:${createHash('sha256').update(bare, 'utf8').digest('hex')}` : undefined;
}

/** The key of an assistant message of a request, made as {@link anchorKeyOfResponse} made it; any other message has none. */
export function anchorKeyOfMessage(message: ChatMessage): string | undefined {
	if (message.role !== 'assistant') {
		return undefined;
	}
	const calls = message.parts.filter((part): part is Extract<Part, { type: 'tool-call' }> => part.type === 'tool-call').map(call => call.callId);
	return anchorKeyOfResponse(textOf(message), calls);
}

/**
 * A message as it came, for the messages a session took after its last anchor. A system
 * message counts by its role alone: a client renders it afresh for every request.
 */
export function rawFingerprintOf(message: ChatMessage): string {
	if (message.role === 'system') {
		return 'system';
	}
	const ids = message.parts.flatMap(part => part.type === 'tool-call' ? [`call:${part.callId}:${part.name}`] : part.type === 'tool-result' ? [`result:${part.callId}`] : []);
	return shortHash(`${message.role}:${textOf(message)}:${imageFingerprint(message)}:${ids.join(',')}`);
}

/** How much of a session's anchors a request still holds. */
export interface AnchorMatch {
	/** How many of the anchors, from the first, the request holds: the place of the last one found. */
	readonly held: number;
	/** Whether every anchor that is not partial was found. */
	readonly complete: boolean;
	/** The index in the request right after the last anchor found; 0 when none was. */
	readonly position: number;
}

/**
 * Finds the anchors in the request, each after the one before. A partial anchor the client
 * dropped is passed over; any other that is missing ends the search, since the chat was
 * rewritten there. Messages with no matching key, such as another model's replies, are passed over.
 */
export function matchAnchors(anchors: readonly AnchorRecord[], messages: readonly ChatMessage[]): AnchorMatch {
	const keys = messages.map(message => {
		const key = anchorKeyOfMessage(message);
		return key === undefined ? undefined : shortHash(key);
	});
	let held = 0;
	let position = 0;
	for (let index = 0; index < anchors.length; index++) {
		const found = keys.indexOf(anchors[index].key, position);
		if (found < 0) {
			if (anchors[index].partial) {
				continue;
			}
			return { held, complete: false, position };
		}
		held = index + 1;
		position = found + 1;
	}
	return { held, complete: true, position };
}

/**
 * Where the new input of a request starts, given the messages the session took after its
 * last anchor (`tail`, as {@link rawFingerprintOf}) and where that anchor is (`from`).
 * The last `transient` messages are ones the client will not send again, so they take no
 * part. Undefined means a rewrite: the tail is not where it was, or nothing follows it.
 */
export function takeTail(tail: readonly string[], messages: readonly ChatMessage[], from: number, transient: number): number | undefined {
	const end = Math.max(from, messages.length - Math.max(transient, 0));
	const incoming = messages.slice(from, end).map(rawFingerprintOf);
	if (incoming.length <= tail.length || tail.some((hash, index) => hash !== incoming[index])) {
		return undefined;
	}
	return from + tail.length;
}
