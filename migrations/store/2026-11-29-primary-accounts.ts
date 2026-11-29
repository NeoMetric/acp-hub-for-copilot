/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { StoreMigrationContext } from './context';

/** The agent types of the registry on 2026-11-29. */
const TYPE_IDS = ['claude', 'codex', 'google'] as const;

/** The state key of the pass this migration replaces. */
const OLD_MARKER = 'accounts.primaryMigrated';

const ID_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface AccountRecord {
	id: string;
	name: string;
	prefix: string;
	aliases: string[];
}

function accountsKey(typeId: string): string {
	return `agentAccounts.${typeId}`;
}

function isValidPrefix(prefix: string): boolean {
	return ID_SHAPE.test(prefix);
}

/** The stored records of a type; an entry that cannot be used is dropped. */
function readRecords(context: StoreMigrationContext, typeId: string): AccountRecord[] {
	const stored = context.config.get<unknown>(accountsKey(typeId));
	if (!Array.isArray(stored)) {
		return [];
	}
	const records: AccountRecord[] = [];
	const ids = new Set<string>();
	const prefixes = new Set<string>();
	for (const entry of stored) {
		const record = entry as Partial<AccountRecord> | null;
		if (typeof record !== 'object' || record === null || typeof record.id !== 'string' || typeof record.name !== 'string') {
			continue;
		}
		if ((record.id !== typeId && !record.id.startsWith(`${typeId}-`)) || !ID_SHAPE.test(record.id) || ids.has(record.id)) {
			continue;
		}
		if (typeof record.prefix !== 'string' || !isValidPrefix(record.prefix) || prefixes.has(record.prefix)) {
			continue;
		}
		const aliases = (Array.isArray(record.aliases) ? record.aliases as unknown[] : []).filter((alias): alias is string => typeof alias === 'string' && isValidPrefix(alias));
		ids.add(record.id);
		prefixes.add(record.prefix);
		records.push({ id: record.id, name: record.name, prefix: record.prefix, aliases });
	}
	return records;
}

const migration: Migration<StoreMigrationContext> = {
	id: '2026-11-29-primary-accounts',
	description: 'Give each agent whose sign-in worked a primary account record, so an upgrade keeps it serving.',
	async up(context) {
		if (context.state.get<boolean>(OLD_MARKER) === true) {
			return;
		}
		for (const typeId of TYPE_IDS) {
			const records = readRecords(context, typeId);
			if (records.some(record => record.id === typeId) || context.state.get<boolean>(`signedIn.${typeId}`) !== true) {
				continue;
			}
			await context.config.set(accountsKey(typeId), [{ id: typeId, name: '', prefix: typeId, aliases: [] }, ...records]);
		}
		await context.state.update(OLD_MARKER, true);
	},
};

export default migration;
