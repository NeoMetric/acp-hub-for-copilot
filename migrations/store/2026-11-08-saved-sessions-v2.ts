/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { StoreMigrationContext } from './context';

/** The state key prefix of each agent's saved sessions; the deletion queue beside each ends in `.deletions`. */
const KEY_PREFIX = 'acpHub.savedSessions.';
const DELETIONS_SUFFIX = '.deletions';

const VERSION = 2;

function isCheckpoint(value: unknown): boolean {
	const checkpoint = value as { messages?: unknown; messageId?: unknown; fingerprint?: unknown; occurrence?: unknown } | null | undefined;
	return typeof checkpoint?.messages === 'number' && typeof checkpoint.messageId === 'string' && typeof checkpoint.fingerprint === 'string' && typeof checkpoint.occurrence === 'number';
}

const migration: Migration<StoreMigrationContext> = {
	id: '2026-11-08-saved-sessions-v2',
	description: 'Bring saved sessions to the layout that holds checkpoints.',
	async up(context) {
		for (const key of context.state.keys()) {
			if (!key.startsWith(KEY_PREFIX) || key.endsWith(DELETIONS_SUFFIX)) {
				continue;
			}
			const stored = context.state.get<unknown>(key);
			if (!Array.isArray(stored)) {
				continue;
			}
			const outdated = (entry: unknown): boolean => typeof entry === 'object' && entry !== null && (entry as { version?: unknown }).version !== VERSION;
			if (!stored.some(outdated)) {
				continue;
			}
			const upgraded = stored.map(entry => {
				if (!outdated(entry)) {
					return entry;
				}
				const { checkpoints } = entry as { checkpoints?: unknown };
				return { ...entry as object, version: VERSION, checkpoints: Array.isArray(checkpoints) ? checkpoints.filter(isCheckpoint) : [] };
			});
			await context.state.update(key, upgraded);
		}
	},
};

export default migration;
