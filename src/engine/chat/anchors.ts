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
 * is compared only to tell a copy of another chat from an unrelated one. `key` is the short
 * hash of the message's anchor key.
 */
export interface AnchorRecord {
	readonly key: string;
	/** A reply cut short (stopped, or failed after some text); a client may drop it, which is no rewrite. */
	readonly partial?: true;
	/**
	 * The short hash of what the session took between the anchor before and this one. Replies of
	 * the same text occur in unrelated chats, so a request counts as a copy of another chat only
	 * when it has the same messages before each reply. The chat's own requests are not held to it.
	 */
	readonly lead?: string;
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

/** What a session holds besides its transcript: its anchors, and what it took after the last whole one. */
export interface AnchorState {
	readonly anchors: AnchorRecord[];
	/** {@link rawFingerprintOf} of each message taken since the last whole anchor; a partial anchor among them is `~<key>`. */
	tail: string[];
}

const PARTIAL = '~';
/** Marks a tail entry that holds tool results alone, which a client may rewrite once it stopped waiting for them. */
const RESULTS = '!';

/** The tail entry of a message: its raw fingerprint, marked when it carries nothing but tool results. */
export function tailEntryOf(message: ChatMessage): string {
	const resultsOnly = message.role !== 'assistant' && message.parts.length > 0 && message.parts.every(part => part.type === 'tool-result');
	return resultsOnly ? `${RESULTS}${rawFingerprintOf(message)}` : rawFingerprintOf(message);
}

/**
 * Adds the anchor of a response the session holds. A whole one starts the tail afresh. A partial
 * one is marked in the tail instead, since the client may drop it and still send what came before.
 */
export function appendAnchor(state: AnchorState, key: string | undefined, partial: boolean): void {
	if (key === undefined) {
		return;
	}
	const lastPartial = state.tail.map(entry => entry.startsWith(PARTIAL)).lastIndexOf(true);
	const record: AnchorRecord = { key: shortHash(key), lead: leadOf(state.tail.slice(lastPartial + 1)), ...(partial ? { partial: true as const } : {}) };
	state.anchors.push(record);
	if (partial) {
		state.tail.push(`${PARTIAL}${record.key}`);
	} else {
		state.tail = [];
	}
}

/** The {@link AnchorRecord.lead} of the tail entries that came before an anchor. */
function leadOf(entries: readonly string[]): string {
	return shortHash(entries.join('\n'));
}

/** What a request means for the session of its chat. */
export type Cut =
	/** The session holds nothing yet: it gets the newest message and the chat before it as a transcript. */
	| { readonly kind: 'fresh' }
	/** The chat goes on after what the session holds; the new input starts at `start`. */
	| { readonly kind: 'continue'; readonly start: number }
	/** The chat was rewritten after what the request still holds of the session. */
	| { readonly kind: 'rewrite'; readonly reason: string };

/**
 * The cut rule: the chat goes on when the request holds every anchor of the session in
 * order, and after the last one exactly what the session took then; anything else is a
 * rewrite, which forks at the last output the session still holds. A request that adds
 * nothing is a retry, and a retry is a rewrite of the last turn.
 */
export function cutOf(state: AnchorState, messages: readonly ChatMessage[], transient: number): Cut {
	if (state.anchors.length === 0 && state.tail.length === 0) {
		return { kind: 'fresh' };
	}
	const match = matchAnchors(state.anchors, messages);
	if (!match.complete) {
		return { kind: 'rewrite', reason: `the request holds ${match.held} of the ${state.anchors.length} reply/replies the session gave, and not the next` };
	}
	const start = takeTail(state.tail, messages, match.position, transient);
	if (start === undefined) {
		return { kind: 'rewrite', reason: `the ${state.tail.length} message(s) after the session's last reply changed` };
	}
	if (start >= messages.length - Math.max(transient, 0)) {
		return { kind: 'rewrite', reason: 'the request adds nothing to what the session holds' };
	}
	return { kind: 'continue', start };
}

/**
 * For a request that continues the running turn: the responses it answers the calls of are
 * held for good now, so their anchors are made whole, and what follows the last becomes the tail.
 */
export function takeContinuation(state: AnchorState, messages: readonly ChatMessage[], taken: number): void {
	const found = locate(state.anchors, messages);
	let after = 0;
	found.forEach((position, index) => {
		if (position < 0) {
			return;
		}
		if (state.anchors[index].partial) {
			state.anchors[index] = wholeOf(state.anchors[index]);
		}
		after = position + 1;
	});
	state.tail = messages.slice(after, Math.max(after, taken)).map(tailEntryOf);
}

function wholeOf(anchor: AnchorRecord): AnchorRecord {
	return { key: anchor.key, ...(anchor.lead === undefined ? {} : { lead: anchor.lead }) };
}

/**
 * Where each anchor is in the request, searched in order, or -1 for one that is missing.
 * The search stops at the first missing anchor that is not partial; the rest are -1.
 */
function locate(anchors: readonly AnchorRecord[], messages: readonly ChatMessage[]): number[] {
	const keys = keysOf(messages);
	const positions = anchors.map(() => -1);
	let after = 0;
	for (let index = 0; index < anchors.length; index++) {
		const found = keys.indexOf(anchors[index].key, after);
		if (found < 0) {
			if (anchors[index].partial) {
				continue;
			}
			break;
		}
		positions[index] = found;
		after = found + 1;
	}
	return positions;
}

/**
 * Notes the messages `[from, end)` of a request as taken by the session. The assistant messages
 * the session was handed in a transcript (`held`) become anchors, as the session now holds them;
 * every other message joins the tail.
 */
export function recordTaken(state: AnchorState, messages: readonly ChatMessage[], from: number, end: number, held?: { readonly from: number; readonly to: number }): void {
	for (let index = Math.max(from, 0); index < Math.min(end, messages.length); index++) {
		const key = held && index >= held.from && index < held.to ? anchorKeyOfMessage(messages[index]) : undefined;
		if (key !== undefined) {
			// A partial reply of the session's own that the client kept is made whole, not held twice.
			const hash = shortHash(key);
			const lastWhole = state.anchors.map(anchor => !anchor.partial).lastIndexOf(true);
			const own = state.anchors.findIndex((anchor, at) => at > lastWhole && anchor.partial && anchor.key === hash);
			if (own >= 0) {
				state.anchors[own] = wholeOf(state.anchors[own]);
				state.tail = [];
			} else {
				appendAnchor(state, key, false);
			}
		} else {
			state.tail.push(tailEntryOf(messages[index]));
		}
	}
}

/** How much of a session's anchors a request still holds. */
export interface AnchorMatch {
	/** How many of the anchors, from the first, the request holds: the place of the last one found. */
	readonly held: number;
	/** Whether every anchor that is not partial was found. */
	readonly complete: boolean;
	/** The index in the request right after the last whole anchor found, where the tail starts; 0 when none was. */
	readonly position: number;
	/** The index in the request right after the last anchor found, partial or whole; 0 when none was. */
	readonly end: number;
}

/** The short hash of each message's anchor key, by index; undefined for a message that has none. */
function keysOf(messages: readonly ChatMessage[]): Array<string | undefined> {
	return messages.map(message => {
		const key = anchorKeyOfMessage(message);
		return key === undefined ? undefined : shortHash(key);
	});
}

/**
 * Finds the anchors in the request, each after the one before. A partial anchor the client
 * dropped is passed over; any other that is missing ends the search, since the chat was
 * rewritten there. Messages with no matching key, such as another model's replies, are passed over.
 */
export function matchAnchors(anchors: readonly AnchorRecord[], messages: readonly ChatMessage[]): AnchorMatch {
	const keys = keysOf(messages);
	let held = 0;
	let after = 0;
	let position = 0;
	for (let index = 0; index < anchors.length; index++) {
		const found = keys.indexOf(anchors[index].key, after);
		if (found < 0) {
			if (anchors[index].partial) {
				continue;
			}
			return { held, complete: false, position, end: after };
		}
		held = index + 1;
		after = found + 1;
		if (!anchors[index].partial) {
			position = after;
		}
	}
	return { held, complete: true, position, end: after };
}

/**
 * How much of another chat's anchors a request holds as its own opening: they must be the
 * request's first assistant messages, in order, with none of its own in between. A copied chat
 * starts with the replies of the chat it was copied from; one that merely shares a reply's
 * text somewhere further on is another chat. A partial anchor may be missing. Each reply must
 * also follow the same messages as in the other chat: unrelated chats can share replies' text.
 * After a partial reply the copy dropped, that cannot be told, so the next reply is not held to it.
 */
export function matchLeading(anchors: readonly AnchorRecord[], messages: readonly ChatMessage[]): AnchorMatch {
	const replies = keysOf(messages).flatMap((key, position) => key === undefined ? [] : [{ key, position }]);
	let next = 0;
	let held = 0;
	let position = 0;
	let end = 0;
	let checkLead = true;
	for (let index = 0; index < anchors.length; index++) {
		const reply = replies[next];
		const anchor = anchors[index];
		const leads = reply !== undefined && (!checkLead || anchor.lead === undefined || leadOf(messages.slice(end, reply.position).map(tailEntryOf)) === anchor.lead);
		if (reply?.key !== anchor.key || !leads) {
			if (anchor.partial) {
				checkLead = false;
				continue;
			}
			return { held, complete: false, position, end };
		}
		next++;
		held = index + 1;
		end = reply.position + 1;
		checkLead = true;
		if (!anchor.partial) {
			position = end;
		}
	}
	return { held, complete: true, position, end };
}

/**
 * Where the new input of a request starts, given the tail of the session and where it starts
 * in the request (`from`). The last `transient` messages are ones the client will not send
 * again, so they take no part. A partial reply marked in the tail is passed over whether the
 * client kept it or not. Tool results the client rewrote once it stopped waiting for them end
 * the tail there, when nothing but results follows them in it: the session holds what came
 * before. Undefined means a rewrite: the tail is not where it was. A request that adds
 * nothing past the tail starts at its end, which the caller reads as a retry.
 */
export function takeTail(tail: readonly string[], messages: readonly ChatMessage[], from: number, transient: number): number | undefined {
	const end = Math.max(from, messages.length - Math.max(transient, 0));
	const keys = keysOf(messages);
	let index = from;
	for (let at = 0; at < tail.length; at++) {
		const entry = tail[at];
		if (entry.startsWith(PARTIAL)) {
			if (index < end && keys[index] === entry.slice(PARTIAL.length)) {
				index++;
			}
			continue;
		}
		if (index < end && tailEntryOf(messages[index]) === entry) {
			index++;
			continue;
		}
		const onlyResultsLeft = tail.slice(at).every(later => later.startsWith(RESULTS) || later.startsWith(PARTIAL));
		return entry.startsWith(RESULTS) && onlyResultsLeft ? index : undefined;
	}
	return index;
}
