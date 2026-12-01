/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { beforeOf, EditTracker, MAX_EDIT_BYTES, readEditable } from '../../../src/engine/agentRuns/editTracker';

const CWD = path.resolve('work');
const FILE = path.join(CWD, 'f.txt');

/** A file system in memory; a missing file reads as `null`, a path in `unreadable` as `undefined`. */
function disk(files: Record<string, string>, unreadable: string[] = []): { files: Map<string, string>; read: (file: string) => string | null | undefined } {
	const map = new Map(Object.entries(files));
	return { files: map, read: file => unreadable.includes(file) ? undefined : map.get(file) ?? null };
}

function diffUpdate(extra: Record<string, unknown>, ...diffs: Array<{ path: string; oldText?: string | null; newText: string }>): Record<string, unknown> {
	return { toolCallId: 't1', content: diffs.map(diff => ({ type: 'diff', ...diff })), ...extra };
}

describe('beforeOf', () => {
	it('takes a snapshot that differs from the file as it is now', () => {
		expect(beforeOf('old', { oldText: 'x', newText: 'y' }, 'new')).toBe('old');
		expect(beforeOf(null, undefined, 'new')).toBeNull();
	});

	it('cannot tell without a diff', () => {
		expect(beforeOf('same', undefined, 'same')).toBeUndefined();
		expect(beforeOf(undefined, undefined, 'same')).toBeUndefined();
	});

	it('says a file was created when the diff has no old text and the file is the new text', () => {
		expect(beforeOf(undefined, { newText: 'hi' }, 'hi')).toBeNull();
		expect(beforeOf('hi', { oldText: null, newText: 'hi' }, 'hi')).toBeNull();
	});

	it('takes the old text as the whole file when the file is the new text', () => {
		expect(beforeOf('y\n', { oldText: 'x\n', newText: 'y\n' }, 'y\n')).toBe('x\n');
	});

	it('accepts a whole-file diff that carries one more trailing newline than the file', () => {
		expect(beforeOf('PROBE_VALUE=18\n', { oldText: 'PROBE_VALUE=17\n\n', newText: 'PROBE_VALUE=18\n\n' }, 'PROBE_VALUE=18\n')).toBe('PROBE_VALUE=17\n');
		expect(beforeOf(undefined, { oldText: null, newText: 'hi\n\n' }, 'hi\n')).toBeNull();
	});

	it('puts the old text back in place of a new text that occurs once', () => {
		expect(beforeOf(undefined, { oldText: 'b', newText: 'B' }, 'a\nB\nc\n')).toBe('a\nb\nc\n');
	});

	it('cannot tell when the new text occurs more than once or not at all', () => {
		expect(beforeOf(undefined, { oldText: 'b', newText: 'B' }, 'B B')).toBeUndefined();
		expect(beforeOf(undefined, { oldText: 'b', newText: 'B' }, 'other')).toBeUndefined();
		expect(beforeOf(undefined, { oldText: 'b', newText: 'B' }, null)).toBeUndefined();
		// A snapshot taken while the agent was rewriting the file can be empty; the diff then tells more.
		expect(beforeOf('', { oldText: 'b', newText: 'B' }, 'a\nB\nc\n')).toBe('a\nb\nc\n');
		expect(beforeOf('', { oldText: 'b', newText: 'B' }, 'other')).toBe('');
		expect(beforeOf('', { oldText: '', newText: 'B' }, 'B\nc')).toBe('');
		expect(beforeOf('', undefined, 'B')).toBe('');
	});
});

describe('EditTracker', () => {
	it('a snippet edit announced before the write uses the snapshot', () => {
		const fake = disk({ [FILE]: 'a\nb\nc\n' });
		const tracker = new EditTracker(CWD, fake.read);

		const announced = tracker.observe({ sessionUpdate: 'tool_call', status: 'pending', ...diffUpdate({}, { path: FILE, oldText: 'b', newText: 'B' }) });
		fake.files.set(FILE, 'a\nB\nc\n');
		const completed = tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });

		expect(announced).toEqual([]);
		expect(completed).toEqual([{ toolCallId: 't1', path: FILE, before: 'a\nb\nc\n', after: 'a\nB\nc\n' }]);
	});

	it.skipIf(process.platform !== 'win32')('a whole-file diff that arrives only on completion is reversed', () => {
		const fake = disk({ [path.win32.normalize('C:/w/f.txt')]: 'y\n' });
		const tracker = new EditTracker(CWD, fake.read);

		const edits = tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', status: 'completed', content: [{ type: 'diff', path: '/C:/w/f.txt', oldText: 'x\n', newText: 'y\n' }] });

		expect(edits).toEqual([{ toolCallId: 't1', path: 'C:\\w\\f.txt', before: 'x\n', after: 'y\n' }]);
	});

	it.skipIf(process.platform !== 'win32')('an Antigravity whole-file diff with an extra trailing newline is reversed', () => {
		const fake = disk({ 'C:\\w\\f.env': 'PROBE_VALUE=18\n' });
		const tracker = new EditTracker(CWD, fake.read);

		const edits = tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', status: 'completed', content: [{ type: 'diff', path: '/C:/w/f.env', oldText: 'PROBE_VALUE=17\n\n', newText: 'PROBE_VALUE=18\n\n' }] });

		expect(edits).toEqual([{ toolCallId: 't1', path: 'C:\\w\\f.env', before: 'PROBE_VALUE=17\n', after: 'PROBE_VALUE=18\n' }]);
	});

	it('a new file has before null', () => {
		const fake = disk({});
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', status: 'pending', ...diffUpdate({}, { path: FILE, oldText: null, newText: 'hi\n' }) });
		fake.files.set(FILE, 'hi\n');
		const edits = tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });

		expect(edits).toEqual([{ toolCallId: 't1', path: FILE, before: null, after: 'hi\n' }]);
	});

	it('a failed tool call emits nothing', () => {
		const fake = disk({ [FILE]: 'a' });
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', status: 'pending', ...diffUpdate({}, { path: FILE, oldText: 'a', newText: 'b' }) });
		fake.files.set(FILE, 'b');

		expect(tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' })).toEqual([]);
		expect(tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })).toEqual([]);
	});

	it('an unchanged file emits nothing', () => {
		const fake = disk({ [FILE]: 'a' });
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', status: 'pending', ...diffUpdate({}, { path: FILE, oldText: 'a', newText: 'b' }) });

		expect(tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })).toEqual([]);
	});

	it('an unreadable file emits nothing', () => {
		const fake = disk({ [FILE]: 'a' }, [FILE]);
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', status: 'pending', ...diffUpdate({}, { path: FILE, oldText: 'a', newText: 'b' }) });
		fake.files.set(FILE, 'b');

		expect(tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })).toEqual([]);
	});

	it('a relative path resolves against cwd', () => {
		const fake = disk({ [FILE]: 'a' });
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', status: 'pending', ...diffUpdate({}, { path: 'f.txt', oldText: 'a', newText: 'b' }) });
		fake.files.set(FILE, 'b');
		const edits = tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });

		expect(edits).toEqual([{ toolCallId: 't1', path: FILE, before: 'a', after: 'b' }]);
	});

	it('a kind edit tool call with locations only is snapshotted', () => {
		const fake = disk({ [FILE]: 'one\n' });
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'edit', status: 'pending', locations: [{ path: FILE }] });
		fake.files.set(FILE, 'two\n');
		const edits = tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });

		expect(edits).toEqual([{ toolCallId: 't1', path: FILE, before: 'one\n', after: 'two\n' }]);
	});

	it('does not snapshot the locations of a tool call that is not an edit', () => {
		const fake = disk({ [FILE]: 'one\n' });
		const tracker = new EditTracker(CWD, fake.read);

		tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'pending', locations: [{ path: FILE }] });
		fake.files.set(FILE, 'two\n');

		expect(tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })).toEqual([]);
	});
});

describe('readEditable', () => {
	const folders: string[] = [];
	afterEach(() => {
		for (const folder of folders.splice(0)) {
			fs.rmSync(folder, { recursive: true, force: true });
		}
	});

	function folder(): string {
		const made = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-edit-'));
		folders.push(made);
		return made;
	}

	it('reads text, reports a missing file as null, and refuses a binary, a large file and a folder', () => {
		const root = folder();
		const text = path.join(root, 'a.txt');
		fs.writeFileSync(text, 'héllo\n');
		fs.writeFileSync(path.join(root, 'bin'), Buffer.from([65, 0, 66]));
		fs.writeFileSync(path.join(root, 'big'), Buffer.alloc(MAX_EDIT_BYTES + 1, 97));

		expect(readEditable(text)).toBe('héllo\n');
		expect(readEditable(path.join(root, 'missing'))).toBeNull();
		expect(readEditable(path.join(root, 'bin'))).toBeUndefined();
		expect(readEditable(path.join(root, 'big'))).toBeUndefined();
		expect(readEditable(root)).toBeUndefined();
	});

	it('refuses a file that is not valid UTF-8, and keeps a byte order mark in the text', () => {
		const root = folder();
		fs.writeFileSync(path.join(root, 'cp1252.txt'), Buffer.from([0x63, 0x61, 0x66, 0xE9]));
		fs.writeFileSync(path.join(root, 'bom.txt'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('hi\n')]));

		expect(readEditable(path.join(root, 'cp1252.txt'))).toBeUndefined();
		expect(readEditable(path.join(root, 'bom.txt'))).toBe('﻿hi\n');
	});
});
