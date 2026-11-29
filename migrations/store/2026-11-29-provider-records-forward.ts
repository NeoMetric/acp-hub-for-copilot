/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { StoreMigrationContext } from './context';

const NEW_KEY = 'providerAccounts';
const OLD_KEY = 'providers';

/** The id prefix of each provider type on 2026-11-29. */
const ID_PREFIXES: Readonly<Record<string, string>> = {
	'opencode-go': 'opencode',
	'openrouter': 'openrouter',
};

const ID_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HEADER_NAME = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;
const RESERVED_HEADERS: ReadonlySet<string> = new Set(['authorization', 'content-type', 'host', 'content-length']);

interface ProviderRecord {
	id: string;
	type: string;
	label: string;
	prefix: string;
	aliases: string[];
	baseUrl?: string;
	headers?: Record<string, string>;
}

function isLegacyDefaultName(name: string): boolean {
	return name.trim().toLowerCase() === 'default';
}

function prefixFor(base: string, name: string): string {
	const slug = name.trim().toLowerCase().replace(/[ -]+/g, '-');
	return slug ? `${base}-${slug}` : base;
}

function headerProblem(name: string, value: string): string | undefined {
	if (!HEADER_NAME.test(name)) {
		return `"${name}" is not a valid header name.`;
	}
	if (RESERVED_HEADERS.has(name.toLowerCase())) {
		return `The header "${name}" is reserved and cannot be set.`;
	}
	if (typeof value !== 'string' || /[\r\n]/.test(value)) {
		return `The value of the header "${name}" must be text without a line break.`;
	}
	return undefined;
}

function headersProblem(headers: Record<string, string>): string | undefined {
	for (const [name, value] of Object.entries(headers)) {
		const problem = headerProblem(name, value);
		if (problem) {
			return problem;
		}
	}
	return undefined;
}

function baseUrlProblem(url: string): string | undefined {
	try {
		const protocol = new URL(url).protocol;
		return protocol === 'http:' || protocol === 'https:' ? undefined : 'The base URL must start with http:// or https://.';
	} catch {
		return 'The base URL is not a valid URL.';
	}
}

function optionalFields(record: Partial<ProviderRecord>, warn: (message: string) => void): Pick<ProviderRecord, 'baseUrl' | 'headers'> {
	const fields: Pick<ProviderRecord, 'baseUrl' | 'headers'> = {};
	if (record.baseUrl !== undefined) {
		const problem = typeof record.baseUrl === 'string' ? baseUrlProblem(record.baseUrl) : 'The base URL must be text.';
		if (problem) {
			warn(`The base URL of the provider "${record.id}" was ignored: ${problem}`);
		} else {
			fields.baseUrl = record.baseUrl;
		}
	}
	if (record.headers !== undefined) {
		const headers = record.headers as unknown;
		const problem = typeof headers !== 'object' || headers === null || Array.isArray(headers)
			? 'The headers must be a map of names to values.'
			: headersProblem(headers as Record<string, string>);
		if (problem) {
			warn(`The headers of the provider "${record.id}" were ignored: ${problem}`);
		} else {
			fields.headers = { ...(headers as Record<string, string>) };
		}
	}
	return fields;
}

/** The records of the old key as the new layout holds them; an entry that cannot be used is dropped and reported. */
function readOldRecords(stored: unknown[], warn: (message: string) => void): ProviderRecord[] {
	const records: ProviderRecord[] = [];
	const ids = new Set<string>();
	const prefixes = new Set<string>();
	for (const entry of stored) {
		const record = entry as Partial<ProviderRecord> | null;
		if (typeof record !== 'object' || record === null || typeof record.id !== 'string' || typeof record.type !== 'string' || typeof record.label !== 'string') {
			warn(`An entry of acpHub.${OLD_KEY} is not a provider and was ignored.`);
			continue;
		}
		const idPrefix = Object.hasOwn(ID_PREFIXES, record.type) ? ID_PREFIXES[record.type] : undefined;
		if (idPrefix === undefined) {
			warn(`The provider "${record.id}" has an unknown type and was ignored.`);
			continue;
		}
		// The first account of a type held the bare prefix whatever its name; any other was `<prefix>-<name>`.
		if (!ID_SHAPE.test(record.id) || (record.id !== idPrefix && record.id !== prefixFor(idPrefix, record.label))) {
			warn(`The provider "${record.id}" does not have a valid id and was ignored.`);
			continue;
		}
		if (ids.has(record.id)) {
			warn(`The provider "${record.id}" is listed twice; the later entry was ignored.`);
			continue;
		}
		const blank = record.id === idPrefix && isLegacyDefaultName(record.label);
		const account = { id: record.id, type: record.type, label: blank ? '' : record.label, prefix: record.id, aliases: [] as string[] };
		if (prefixes.has(account.prefix)) {
			warn(`The prefix "${account.prefix}" of the provider "${record.id}" is listed twice; the later entry was ignored.`);
			continue;
		}
		ids.add(record.id);
		prefixes.add(account.prefix);
		records.push({ ...account, ...optionalFields(record, warn) });
	}
	return records;
}

const migration: Migration<StoreMigrationContext> = {
	id: '2026-11-29-provider-records-forward',
	description: 'Copy the provider records to the key that holds prefixes.',
	async up(context) {
		const old = context.config.get<unknown>(OLD_KEY);
		if (context.config.get<unknown>(NEW_KEY) === undefined && Array.isArray(old)) {
			await context.config.set(NEW_KEY, readOldRecords(old, message => context.log(message, 'warn')));
		}
	},
};

export default migration;
