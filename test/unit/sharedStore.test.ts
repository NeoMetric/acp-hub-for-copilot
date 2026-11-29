/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSharedStore } from '../../src/core/sharedStore';
import { createFileStore } from '../../src/engine/store/fileStore';

const roots: string[] = [];

/** A folder of its own for one test, removed afterwards. */
function tempRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-migration-'));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

describe('the shared store', () => {
	it('opens the store at the shared root', async () => {
		const root = tempRoot();
		const warned: string[] = [];

		const opened = openSharedStore({ root, fallbackRoot: path.join(root, 'global-storage'), log: (message, level) => { if (level === 'warn') { warned.push(message); } } });

		expect(opened.root).toBe(path.resolve(root));
		expect(warned).toEqual([]);
		await opened.store.state.update('kept', true);
		expect(createFileStore(root).state.get('kept')).toBe(true);
	});

	it('falls back to the global storage folder when the shared root cannot be created', async () => {
		const root = tempRoot();
		const blocked = path.join(root, 'not-a-folder');
		fs.writeFileSync(blocked, 'a file stands where the folder would be');
		const fallback = path.join(root, 'global-storage');
		const warned: string[] = [];
		const log = (message: string, level?: string): void => { if (level === 'warn') { warned.push(message); } };

		const opened = openSharedStore({ root: path.join(blocked, 'store'), fallbackRoot: fallback, log });

		expect(opened.root).toBe(path.resolve(fallback));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain(path.join(blocked, 'store'));
		await opened.store.state.update('kept', true);
		expect(createFileStore(fallback).state.get('kept')).toBe(true);
	});

	const isRoot = process.getuid?.() === 0;
	it.skipIf(process.platform === 'win32' || isRoot)('falls back when the shared root is read-only', () => {
		const root = tempRoot();
		const readOnly = path.join(root, 'read-only');
		fs.mkdirSync(readOnly);
		fs.chmodSync(readOnly, 0o500);
		const fallback = path.join(root, 'global-storage');
		const warned: string[] = [];

		const opened = openSharedStore({ root: readOnly, fallbackRoot: fallback, log: (message, level) => { if (level === 'warn') { warned.push(message); } } });

		expect(opened.root).toBe(path.resolve(fallback));
		expect(warned).toHaveLength(1);
	});
});
