/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';

/**
 * Moves a file or folder. A rename can fail for reasons other than a missing
 * source (another volume, a handle held open on Windows), so any rename error
 * falls back to a copy followed by a removal of the source that ignores its own
 * errors: the data is at the target either way.
 */
export function moveFolder(from: string, to: string): void {
	fs.mkdirSync(path.dirname(to), { recursive: true });
	try {
		fs.renameSync(from, to);
		return;
	} catch {
		// Fall through to the copy.
	}
	try {
		fs.cpSync(from, to, { recursive: true });
	} catch (error) {
		// A half copy would pass for the real thing on the next attempt, so it goes.
		fs.rmSync(to, { recursive: true, force: true });
		throw error;
	}
	try {
		fs.rmSync(from, { recursive: true, force: true });
	} catch {
		// What could not be removed stays behind; the copy is complete.
	}
}

/**
 * Moves every child of `from` into `to`. A name already taken in `to` keeps its
 * content: the incoming child gets `.old` appended, then `.old2`, `.old3`, …
 */
export function mergeFolder(from: string, to: string): void {
	fs.mkdirSync(to, { recursive: true });
	for (const name of fs.readdirSync(from)) {
		let target = path.join(to, name);
		for (let n = 1; exists(target); n++) {
			target = path.join(to, `${name}.old${n === 1 ? '' : n}`);
		}
		moveFolder(path.join(from, name), target);
	}
	try {
		fs.rmdirSync(from);
	} catch {
		// Not empty or busy: leave it.
	}
}

function exists(target: string): boolean {
	try {
		fs.lstatSync(target);
		return true;
	} catch {
		return false;
	}
}
