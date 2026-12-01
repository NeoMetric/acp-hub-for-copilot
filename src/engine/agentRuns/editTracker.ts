/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunEditWire } from '../../hosts/http/wire';

/** A file larger than this gets no edit event. */
export const MAX_EDIT_BYTES = 2 * 1024 * 1024;

/** The diff of one file as a tool call reports it. */
export interface EditDiff {
	readonly oldText?: string | null;
	readonly newText: string;
}

/**
 * What a file held before an edit, from the snapshot taken when the tool call first named it, the
 * diff the tool call reported and the file as it is now. `undefined` means it cannot be told.
 */
export function beforeOf(snapshot: string | null | undefined, diff: EditDiff | undefined, after: string | null): string | null | undefined {
	// An empty snapshot may have been read while the agent was still rewriting the file, so a diff that can say better wins.
	if (snapshot === '' && after !== null && after !== '' && typeof diff?.oldText === 'string' && diff.oldText !== '') {
		const rebuilt = rebuiltFrom(diff, after);
		if (rebuilt !== undefined) {
			return rebuilt;
		}
	}
	if (snapshot !== undefined && snapshot !== after) {
		return snapshot;
	}
	return diff ? rebuiltFrom(diff, after) : undefined;
}

/** What the file held before, from the diff and the file as it is now. */
function rebuiltFrom(diff: EditDiff, after: string | null): string | null | undefined {
	if (after === diff.newText) {
		return typeof diff.oldText === 'string' ? diff.oldText : null;
	}
	// Antigravity ends the whole-file texts of a diff with one newline more than the file has.
	if (after !== null && diff.newText === `${after}\n`) {
		const old = diff.oldText;
		return typeof old === 'string' ? (old.endsWith('\n') ? old.slice(0, -1) : old) : null;
	}
	if (typeof diff.oldText === 'string' && after !== null && diff.newText.length > 0) {
		const at = after.indexOf(diff.newText);
		if (at >= 0 && after.indexOf(diff.newText, at + 1) < 0) {
			return after.slice(0, at) + diff.oldText + after.slice(at + diff.newText.length);
		}
	}
	return undefined;
}

/** Reads a file as UTF-8 text: `null` when it does not exist, `undefined` when it is unreadable, binary or too large. */
export function readEditable(file: string): string | null | undefined {
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size > MAX_EDIT_BYTES) {
			return undefined;
		}
		// A file that is not UTF-8 would be written back damaged, and a byte order mark must stay in the text.
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
		return text.includes('\u0000') ? undefined : text;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
	}
}

interface Tracked {
	readonly snapshot: string | null | undefined;
	diff: EditDiff | undefined;
}

interface TrackedCall {
	kind: string | undefined;
	readonly files: Map<string, Tracked>;
}

/**
 * Follows the tool calls of a turn and, when one that edits files completes, reports each file with
 * what it held before and what it holds now. A snapshot of each file is taken when a tool call first
 * names it, since the agent may write before it says what it wrote.
 */
export class EditTracker {

	private readonly calls = new Map<string, TrackedCall>();

	constructor(private readonly cwd: string, private readonly read: (file: string) => string | null | undefined) { }

	observe(update: Readonly<Record<string, unknown>>): RunEditWire[] {
		const id = update.toolCallId;
		if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') || typeof id !== 'string') {
			return [];
		}
		let call = this.calls.get(id);
		if (!call) {
			call = { kind: undefined, files: new Map() };
			this.calls.set(id, call);
		}
		if (typeof update.kind === 'string') {
			call.kind = update.kind;
		}
		for (const diff of diffsOf(update)) {
			const file = this.track(call, diff.path);
			file.diff = { oldText: diff.oldText, newText: diff.newText };
		}
		if (call.kind === 'edit' || call.kind === 'delete' || call.kind === 'move') {
			for (const location of locationsOf(update)) {
				this.track(call, location);
			}
		}
		if (update.status === 'failed') {
			this.calls.delete(id);
			return [];
		}
		if (update.status !== 'completed') {
			return [];
		}
		this.calls.delete(id);
		const edits: RunEditWire[] = [];
		for (const [file, tracked] of call.files) {
			const after = this.read(file);
			if (after === undefined) {
				continue;
			}
			const before = beforeOf(tracked.snapshot, tracked.diff, after);
			if (before !== undefined && before !== after) {
				edits.push({ toolCallId: id, path: file, before, after });
			}
		}
		return edits;
	}

	private track(call: TrackedCall, rawPath: string): Tracked {
		const file = path.resolve(this.cwd, rawPath.replace(/^\/([A-Za-z]:[\\/])/, '$1'));
		let tracked = call.files.get(file);
		if (!tracked) {
			tracked = { snapshot: this.read(file), diff: undefined };
			call.files.set(file, tracked);
		}
		return tracked;
	}
}

function diffsOf(update: Readonly<Record<string, unknown>>): Array<{ path: string; oldText?: string | null; newText: string }> {
	if (!Array.isArray(update.content)) {
		return [];
	}
	return update.content.flatMap((item: unknown) => {
		const diff = item as { type?: unknown; path?: unknown; oldText?: unknown; newText?: unknown } | null;
		return diff?.type === 'diff' && typeof diff.path === 'string' && typeof diff.newText === 'string'
			? [{ path: diff.path, oldText: typeof diff.oldText === 'string' ? diff.oldText : null, newText: diff.newText }]
			: [];
	});
}

function locationsOf(update: Readonly<Record<string, unknown>>): string[] {
	if (!Array.isArray(update.locations)) {
		return [];
	}
	return update.locations.flatMap((item: unknown) => {
		const location = item as { path?: unknown } | null;
		return typeof location?.path === 'string' ? [location.path] : [];
	});
}
