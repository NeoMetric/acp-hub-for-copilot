/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createFileStore, type FileStore } from '../engine/store/fileStore';
import type { Log } from './logging';

export interface SharedStore {
	readonly store: FileStore;
	/** The folder the store is in: the shared one, or the fallback when that could not be written. */
	readonly root: string;
}

/**
 * The store both gateways read and write, at the shared root. A root that
 * cannot be written — a read-only home folder, say — falls back to the
 * extension's own storage folder, with a warning, so the extension still works.
 */
export function openSharedStore(options: { root: string; fallbackRoot: string; log: Log }): SharedStore {
	try {
		return { store: openAt(options.root), root: path.resolve(options.root) };
	} catch (error) {
		options.log(`Could not keep the shared store in ${path.resolve(options.root)} (${messageOf(error)}); keeping it in ${path.resolve(options.fallbackRoot)} instead.`, 'warn');
		return { store: openAt(options.fallbackRoot), root: path.resolve(options.fallbackRoot) };
	}
}

/**
 * Opens the store at `root` once a probe file has proved the folder writable:
 * a read-only folder accepts the directory and only fails on the first write.
 */
function openAt(root: string): FileStore {
	const directory = path.resolve(root);
	const store = createFileStore(directory);
	const probe = path.join(directory, `.writable-${process.pid}.tmp`);
	fs.writeFileSync(probe, '');
	fs.rmSync(probe, { force: true });
	return store;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
