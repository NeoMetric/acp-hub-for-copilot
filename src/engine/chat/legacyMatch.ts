/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ChatMessage, Part } from '../model/chat';
import { anchorKeyOfMessage, tailEntryOf, type AnchorRecord } from './anchors';
import { imageFingerprint, textOf } from './messages';
import { SAVED_SESSION_VERSION, shortHash, type SavedSession } from './sessionStore';

/**
 * Saved sessions of version 2 held a hash of every message the session had been given,
 * user and assistant alike, by position. Their user messages cannot be compared any more:
 * the hash was taken after text the client adds had been cut out. Their assistant messages
 * can: the hash of a reply was taken of its own text, calls and images, which the client
 * sends back unchanged. So a version 2 entry is matched on its replies alone, by position,
 * and rewritten as version 3 once a request has shown where its anchors are.
 */

/** Whether the entry is of version 2: it has a history and no anchors. */
export function isVersion2(entry: SavedSession): entry is SavedSession & { readonly history: readonly string[] } {
	return entry.anchors === undefined && Array.isArray(entry.history);
}

/** The hash version 2 took of an assistant message: role number 2, its text, its images and its calls. */
function version2HashOf(message: ChatMessage): string {
	const calls = message.parts.filter((part): part is Extract<Part, { type: 'tool-call' }> => part.type === 'tool-call').map(call => `call:${call.callId}:${call.name}`);
	return shortHash(`2:${textOf(message)}:${imageFingerprint(message)}:${calls.join(',')}`);
}

/**
 * How many leading positions of the request agree with a version 2 entry: the position of
 * the first reply that differs, or else as far as both reach. `taken` is how many messages
 * of the request the client will send again.
 */
export function legacyAgreement(entry: SavedSession & { readonly history: readonly string[] }, messages: readonly ChatMessage[], taken: number): number {
	const reach = Math.min(entry.history.length, taken, messages.length);
	for (let index = 0; index < reach; index++) {
		if (messages[index].role === 'assistant' && version2HashOf(messages[index]) !== entry.history[index]) {
			return index;
		}
	}
	return reach;
}

/**
 * The entry as version 3, read from a request that agrees with it below `upTo`: the replies
 * there become its anchors, whoever wrote them, and the messages it took after the last one
 * its tail. Each checkpoint below the bound learns how many anchors it sits after; the rest are dropped.
 */
export function upgradeV2(entry: SavedSession & { readonly history: readonly string[] }, messages: readonly ChatMessage[], upTo: number): SavedSession {
	const limit = Math.min(upTo, messages.length);
	const anchors: AnchorRecord[] = [];
	const positions: number[] = [];
	for (let index = 0; index < limit; index++) {
		const key = anchorKeyOfMessage(messages[index]);
		if (key !== undefined) {
			anchors.push({ key: shortHash(key) });
			positions.push(index);
		}
	}
	const after = (positions.at(-1) ?? -1) + 1;
	const tail = messages.slice(after, Math.max(after, Math.min(entry.history.length, limit))).map(tailEntryOf);
	const checkpoints = (entry.checkpoints ?? [])
		.filter(checkpoint => checkpoint.messages <= limit)
		.map(checkpoint => ({ ...checkpoint, anchors: positions.filter(position => position < checkpoint.messages).length }));
	const { history: _history, ...rest } = entry;
	return { ...rest, version: SAVED_SESSION_VERSION, anchors, tail, checkpoints };
}
