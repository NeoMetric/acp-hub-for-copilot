/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Migration } from '../../src/core/migrations';
import { moveFolder } from '../shared/moveFolder';
import type { VscodeMigrationContext } from './context';

/** The key the released extension set when it had moved the installs; a store that has it is not moved again. */
const OLD_MARKER = 'acpHub.installsMigrated';

/**
 * Moves the agents an older version installed under its own storage folder —
 * `<globalStorageDir>/<agentId>` — into the shared root both gateways read, so
 * an upgrade does not make every installed agent look missing. An agent the
 * shared root already has is skipped, and a source only leaves once its
 * contents are in place. A failed move throws after the loop, so the next
 * activation tries the agents still in the old folder again.
 */
const migration: Migration<VscodeMigrationContext> = {
	id: '2026-11-10-agent-installs',
	description: 'move the agents installed under the extension\'s own folder into the shared root',
	async up(context) {
		if (context.state.get<boolean>(OLD_MARKER) === true) {
			return;
		}
		const source = path.resolve(context.globalStorageDir);
		const target = path.resolve(context.agentsRoot);
		// The shared root fell back to the extension's own folder: the installs are already where they belong.
		if (source === path.dirname(target)) {
			return;
		}
		let moved = 0;
		let failed = 0;
		let firstError: unknown;
		for (const id of context.agentIds) {
			const from = path.join(source, id);
			const to = path.join(target, id);
			if (fs.existsSync(to) || !fs.existsSync(from)) {
				continue;
			}
			try {
				moveFolder(from, to);
				moved += 1;
				context.log(`Moved ${id} from ${from} to ${to}.`);
			} catch (error) {
				failed += 1;
				firstError ??= error;
				context.log(`Could not move ${from} to ${to}: ${messageOf(error)}`, 'warn');
			}
		}
		context.log(`Moved ${moved} of ${context.agentIds.length} agent installs into ${target}.${failed > 0 ? ` ${failed} kept where they were.` : ''}`);
		if (firstError !== undefined) {
			throw firstError instanceof Error ? firstError : new Error(String(firstError));
		}
	},
};

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default migration;
