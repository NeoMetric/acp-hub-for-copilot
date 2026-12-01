/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { pathToFileURL } from 'node:url';
import type { RunEditWire } from '../http/wire';
import type { ResultContent, TranslatorHooks, TurnContext } from './turns';

/** The scheme the host serves edit texts under. */
export const CONTENT_SCHEME = 'ahp-hub-content:';

/** What the recorder needs of the sessions. */
export interface EditSessions {
	sessionOf(chat: string): string | undefined;
	contentsOf(session: string): Record<string, string> | undefined;
	persist(session: string): void;
}

// Past this many lines on both sides the diff counts only what lies between the common ends.
const MAX_CELLS = 4_000_000;

function linesOf(text: string): string[] {
	if (text === '') {
		return [];
	}
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') {
		lines.pop();
	}
	return lines;
}

/** The lines added and removed between two texts. */
export function diffOf(before: string, after: string): { added: number; removed: number } {
	const a = linesOf(before);
	const b = linesOf(after);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) {
		start++;
	}
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const left = a.slice(start, endA);
	const right = b.slice(start, endB);
	if (left.length === 0 || right.length === 0 || left.length * right.length > MAX_CELLS) {
		return { added: right.length, removed: left.length };
	}
	// The longest common subsequence of what differs; every other line is removed or added.
	let previous = new Array<number>(right.length + 1).fill(0);
	for (const line of left) {
		const row = new Array<number>(right.length + 1).fill(0);
		for (let j = 0; j < right.length; j++) {
			row[j + 1] = line === right[j] ? previous[j] + 1 : Math.max(previous[j + 1], row[j]);
		}
		previous = row;
	}
	const common = previous[right.length];
	return { added: right.length - common, removed: left.length - common };
}

/** Holds the edits of a turn's tool calls until the call completes, and serves their texts through the session. */
export class EditRecorder implements NonNullable<TranslatorHooks['edits']> {
	private readonly held = new Map<string, RunEditWire[]>();

	constructor(private readonly sessions: EditSessions) { }

	record(edit: RunEditWire, context: TurnContext): void {
		const key = `${context.chat}\n${edit.toolCallId}`;
		this.held.set(key, [...(this.held.get(key) ?? []), edit]);
	}

	/** Lets go of the edits of a chat whose turn is over without their calls having completed. */
	release(chat: string): void {
		for (const key of [...this.held.keys()]) {
			if (key.startsWith(`${chat}\n`)) {
				this.held.delete(key);
			}
		}
	}

	contentFor(toolCallId: string, context: TurnContext): ResultContent[] {
		const key = `${context.chat}\n${toolCallId}`;
		const edits = this.held.get(key) ?? [];
		this.held.delete(key);
		const session = this.sessions.sessionOf(context.chat);
		const contents = session === undefined ? undefined : this.sessions.contentsOf(session);
		if (session === undefined || !contents) {
			return [];
		}
		const blocks = edits.map((edit): ResultContent => {
			const uri = pathToFileURL(edit.path).href;
			const side = (text: string | null): Record<string, unknown> => text === null ? {} : { uri, content: { uri: this.store(session, contents, text) } };
			const before = edit.before === null ? undefined : side(edit.before);
			const after = edit.after === null ? undefined : side(edit.after);
			return {
				type: 'fileEdit',
				...(before ? { before } : {}),
				...(after ? { after } : {}),
				diff: diffOf(edit.before ?? '', edit.after ?? ''),
			};
		});
		if (blocks.length > 0) {
			this.sessions.persist(session);
		}
		return blocks;
	}

	private store(session: string, contents: Record<string, string>, text: string): string {
		const id = session.replace(/^[^:]+:\/*/, '');
		const uri = `${CONTENT_SCHEME}/${id}/${Object.keys(contents).length}`;
		contents[uri] = text;
		return uri;
	}
}
