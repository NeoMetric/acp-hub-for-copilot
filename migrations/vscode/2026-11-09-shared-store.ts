/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { Migration } from '../../src/core/migrations';
import type { VscodeMigrationContext } from './context';

/** The key the released extension set when it had copied its state; a store that has it is not copied again. */
const OLD_MARKER = 'acpHub.storeMigrated';

/** Everything the extension saved under `acpHub.`, and the sign-in flag of each agent. */
const MIGRATED_PREFIXES = ['acpHub.', 'signedIn.'];
/** The one key the sidebar saved outside those prefixes. */
const MIGRATED_KEYS = ['sidebar.visibleAgents'];

/**
 * Copies what the extension kept in its Memento into the store. The Memento
 * keeps its values so a downgrade still finds them; a key the store already
 * has wins, since the other gateway may have written it last.
 */
const migration: Migration<VscodeMigrationContext> = {
	id: '2026-11-09-shared-store',
	description: 'copy the extension\'s saved state into the shared store',
	async up(context) {
		if (context.state.get<boolean>(OLD_MARKER) === true || context.legacyState === undefined) {
			return;
		}
		const source = context.legacyState;
		// Queued before the first await, so a reader of the store sees the values as soon as this returns.
		const copies: Promise<void>[] = [];
		for (const key of source.keys()) {
			if (!isMigratedKey(key) || context.state.get(key) !== undefined) {
				continue;
			}
			const value = source.get(key);
			if (value !== undefined) {
				copies.push(context.state.update(key, value));
			}
		}
		await Promise.all(copies);
	},
};

function isMigratedKey(key: string): boolean {
	return key !== OLD_MARKER
		&& (MIGRATED_PREFIXES.some(prefix => key.startsWith(prefix)) || MIGRATED_KEYS.includes(key));
}

export default migration;
