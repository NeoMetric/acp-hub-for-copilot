import { isValidPrefix, legacyProvider } from './accountNames';
import { providerIdOf, type ProviderAdapter } from './provider';
import { findProviderAdapter } from './providers';
import type { ConfigReader } from './settings';

export { providerIdOf } from './provider';

/** One key-based provider, as `config.json` stores it. */
export interface ProviderRecord {
	id: string;
	type: string;
	label: string;
	prefix: string;
	aliases: string[];
	baseUrl?: string;
	headers?: Record<string, string>;
}

/** The key the records are stored under, without the `acpHub.` prefix. */
export const PROVIDERS_KEY = 'providerAccounts';

/** The key the records were stored under before they had prefixes. Only read, never written. */
export const LEGACY_PROVIDERS_KEY = 'providers';

const MAX_LABEL_LENGTH = 20;

const ID_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const HEADER_NAME = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;

/** Headers the hub sets itself; a provider's extra headers may not replace them. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set(['authorization', 'content-type', 'host', 'content-length']);

/** The message that says why the label cannot be used, or `undefined` when it can. */
export function validateProviderLabel(label: string, takenIds: ReadonlySet<string>, idPrefix: string): string | undefined {
	const trimmed = label.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_LABEL_LENGTH) {
		return `The label must have 1 to ${MAX_LABEL_LENGTH} characters.`;
	}
	if (!/^[A-Za-z0-9 -]+$/.test(trimmed) || !/[A-Za-z0-9]/.test(trimmed)) {
		return 'The label may use letters, digits, spaces and hyphens only.';
	}
	const id = providerIdOf(idPrefix, trimmed);
	if (!ID_SHAPE.test(id)) {
		return 'The label cannot start or end with a hyphen.';
	}
	if (takenIds.has(id)) {
		return 'An agent, account or provider with this name already exists.';
	}
	return undefined;
}

/** The message that says why one header cannot be sent, or `undefined` when it can. */
export function validateHeader(name: string, value: string): string | undefined {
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

export function validateHeaders(headers: Record<string, string>): string | undefined {
	for (const [name, value] of Object.entries(headers)) {
		const problem = validateHeader(name, value);
		if (problem) {
			return problem;
		}
	}
	return undefined;
}

export function validateBaseUrl(url: string): string | undefined {
	try {
		const protocol = new URL(url).protocol;
		return protocol === 'http:' || protocol === 'https:' ? undefined : 'The base URL must start with http:// or https://.';
	} catch {
		return 'The base URL is not a valid URL.';
	}
}

/** The stored records; an entry that cannot be used is dropped and reported. */
export function readProviders(config: ConfigReader, warn: (message: string) => void = () => { }, adapterOf: (type: string) => Pick<ProviderAdapter, 'idPrefix'> | undefined = findProviderAdapter): ProviderRecord[] {
	const current = config.get<unknown>(PROVIDERS_KEY);
	const legacy = current === undefined;
	const key = legacy ? LEGACY_PROVIDERS_KEY : PROVIDERS_KEY;
	const stored = legacy ? config.get<unknown>(key) : current;
	if (!Array.isArray(stored)) {
		return [];
	}
	const records: ProviderRecord[] = [];
	const ids = new Set<string>();
	const prefixes = new Set<string>();
	for (const entry of stored) {
		const record = entry as Partial<ProviderRecord> | null;
		if (typeof record !== 'object' || record === null || typeof record.id !== 'string' || typeof record.type !== 'string' || typeof record.label !== 'string') {
			warn(`An entry of acpHub.${key} is not a provider and was ignored.`);
			continue;
		}
		const adapter = adapterOf(record.type);
		if (!adapter) {
			warn(`The provider "${record.id}" has an unknown type and was ignored.`);
			continue;
		}
		// Before the move, the first account of a type held the bare prefix whatever its name; any other was `<prefix>-<name>`.
		if (!ID_SHAPE.test(record.id) || (legacy && record.id !== adapter.idPrefix && record.id !== providerIdOf(adapter.idPrefix, record.label))) {
			warn(`The provider "${record.id}" does not have a valid id and was ignored.`);
			continue;
		}
		if (ids.has(record.id)) {
			warn(`The provider "${record.id}" is listed twice; the later entry was ignored.`);
			continue;
		}
		const identity = { id: record.id, type: record.type, label: record.label };
		const account = legacy ? legacyProvider(identity, adapter.idPrefix) : currentProvider({ ...record, ...identity }, warn);
		if (!account) {
			continue;
		}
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

function currentProvider(record: Partial<ProviderRecord> & { id: string; type: string; label: string }, warn: (message: string) => void): Pick<ProviderRecord, 'id' | 'type' | 'label' | 'prefix' | 'aliases'> | undefined {
	if (typeof record.prefix !== 'string' || !isValidPrefix(record.prefix)) {
		warn(`The provider "${record.id}" does not have a valid prefix and was ignored.`);
		return undefined;
	}
	const aliases: string[] = [];
	for (const alias of Array.isArray(record.aliases) ? record.aliases as unknown[] : []) {
		if (typeof alias === 'string' && isValidPrefix(alias)) {
			aliases.push(alias);
		} else {
			warn(`An alias of the provider "${record.id}" is not valid and was ignored.`);
		}
	}
	return { id: record.id, type: record.type, label: record.label, prefix: record.prefix, aliases };
}

/**
 * Copies the records from the old key to the new one, where the new one is not set yet.
 * The old key is left as it is. What it writes is what {@link readProviders} returns before it.
 */
export async function copyProvidersForward(options: {
	readonly config: ConfigReader;
	write(key: string, value: ProviderRecord[]): Promise<void>;
	warn?: (message: string) => void;
	adapterOf?: (type: string) => Pick<ProviderAdapter, 'idPrefix'> | undefined;
}): Promise<void> {
	if (options.config.get<unknown>(PROVIDERS_KEY) === undefined && Array.isArray(options.config.get<unknown>(LEGACY_PROVIDERS_KEY))) {
		await options.write(PROVIDERS_KEY, readProviders(options.config, options.warn, options.adapterOf));
	}
}
function optionalFields(record: Partial<ProviderRecord>, warn: (message: string) => void): Pick<ProviderRecord, 'baseUrl' | 'headers'> {
	const fields: Pick<ProviderRecord, 'baseUrl' | 'headers'> = {};
	if (record.baseUrl !== undefined) {
		const problem = typeof record.baseUrl === 'string' ? validateBaseUrl(record.baseUrl) : 'The base URL must be text.';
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
			: validateHeaders(headers as Record<string, string>);
		if (problem) {
			warn(`The headers of the provider "${record.id}" were ignored: ${problem}`);
		} else {
			fields.headers = { ...(headers as Record<string, string>) };
		}
	}
	return fields;
}
