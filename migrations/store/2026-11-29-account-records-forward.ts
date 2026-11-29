/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { StoreMigrationContext } from './context';

/** The agent types of the registry on 2026-11-29. */
const TYPE_IDS = ['claude', 'codex', 'google'] as const;

const ID_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface AccountRecord {
	id: string;
	name: string;
	prefix: string;
	aliases: string[];
}

function newKey(typeId: string): string {
	return `agentAccounts.${typeId}`;
}

function oldKey(typeId: string): string {
	return `accounts.${typeId}`;
}

function isLegacyDefaultName(name: string): boolean {
	return name.trim().toLowerCase() === 'default';
}

/** The records of the old key as the new layout holds them; an entry that cannot be used is dropped and reported. */
function readOldRecords(stored: unknown[], typeId: string, warn: (message: string) => void): AccountRecord[] {
	const records: AccountRecord[] = [];
	const ids = new Set<string>();
	const prefixes = new Set<string>();
	for (const entry of stored) {
		const record = entry as Partial<AccountRecord> | null;
		if (typeof record !== 'object' || record === null || typeof record.id !== 'string' || typeof record.name !== 'string') {
			warn(`An entry of acpHub.${oldKey(typeId)} is not an account and was ignored.`);
			continue;
		}
		if ((record.id !== typeId && !record.id.startsWith(`${typeId}-`)) || !ID_SHAPE.test(record.id)) {
			warn(`The account "${record.id}" does not have a valid id and was ignored.`);
			continue;
		}
		if (ids.has(record.id)) {
			warn(`The account "${record.id}" is listed twice; the later entry was ignored.`);
			continue;
		}
		const blank = record.id === typeId && isLegacyDefaultName(record.name);
		const account: AccountRecord = { id: record.id, name: blank ? '' : record.name, prefix: record.id, aliases: [] };
		if (prefixes.has(account.prefix)) {
			warn(`The prefix "${account.prefix}" of the account "${record.id}" is listed twice; the later entry was ignored.`);
			continue;
		}
		ids.add(record.id);
		prefixes.add(account.prefix);
		records.push(account);
	}
	return records;
}

const migration: Migration<StoreMigrationContext> = {
	id: '2026-11-29-account-records-forward',
	description: 'Copy each agent type\'s account records to the key that holds prefixes.',
	async up(context) {
		for (const typeId of TYPE_IDS) {
			const old = context.config.get<unknown>(oldKey(typeId));
			if (context.config.get<unknown>(newKey(typeId)) === undefined && Array.isArray(old)) {
				await context.config.set(newKey(typeId), readOldRecords(old, typeId, message => context.log(message, 'warn')));
			}
		}
	},
};

export default migration;
