import type { AgentAdapter, LaunchContext, LaunchSpec } from './adapter';
import { isValidPrefix, legacyAccount } from './accountNames';
import type { ConfigReader } from './settings';
import { settingKey } from './settings';

/**
 * One account of an agent type, as `config.json` stores it. The record whose id is the
 * type id is the primary account: it runs on the agent's own sign-in, and its models keep
 * the short ids. Any other record is an extra account with a folder of its own.
 */
export interface AccountRecord {
	id: string;
	name: string;
	prefix: string;
	aliases: string[];
}

/** The settings an account keeps for itself; every other key is read under the type id. */
export const PER_ACCOUNT_SETTINGS: ReadonlySet<string> = new Set(['enabled']);

/** The card switch that turns all extra accounts of a type on or off (default on). */
export const ACCOUNTS_ENABLED_KEY = 'accountsEnabled';

const MAX_NAME_LENGTH = 20;

/** A stored id is a folder name too, so it may hold nothing that can leave the account folder. */
const ID_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The key the records of a type are stored under, without the `acpHub.` prefix. */
export function accountsKey(typeId: string): string {
	return `agentAccounts.${typeId}`;
}

/** The key the records were stored under before they had prefixes. Only read, never written. */
export function legacyAccountsKey(typeId: string): string {
	return `accounts.${typeId}`;
}

/** The id of the adapter whose folder holds the program: the type id for an account copy. */
export function typeIdOf(adapter: AgentAdapter): string {
	return adapter.installId ?? adapter.id;
}

export function accountsSupported(adapter: AgentAdapter, platform: NodeJS.Platform = process.platform): boolean {
	return !!adapter.accounts && !isExtraAccount(adapter) && platform === 'win32';
}

export function accountId(typeId: string, name: string): string {
	return `${typeId}-${name.trim().toLowerCase().replace(/[ -]+/g, '-')}`;
}

/** The message that says why the name cannot be used, or `undefined` when it can. */
export function validateAccountName(name: string, existing: readonly Pick<AccountRecord, 'name'>[], takenIds: ReadonlySet<string>, typeId: string): string | undefined {
	const trimmed = name.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
		return `The name must have 1 to ${MAX_NAME_LENGTH} characters.`;
	}
	if (!/^[A-Za-z0-9 -]+$/.test(trimmed) || !/[A-Za-z0-9]/.test(trimmed)) {
		return 'The name may use letters, digits, spaces and hyphens only.';
	}
	const lower = trimmed.toLowerCase();
	if (existing.some(record => record.name.trim().toLowerCase() === lower) || takenIds.has(accountId(typeId, trimmed))) {
		return 'An account with this name already exists.';
	}
	return undefined;
}

/** Whether the adapter is one more account of another agent: only then does it have an `installId` of its own. */
export function isExtraAccount(adapter: AgentAdapter): boolean {
	return adapter.installId !== undefined && adapter.installId !== adapter.id;
}

/** The vendor of an account: the type's own for a blank name. */
export function accountVendor(typeVendor: string, name: string): string {
	return name === '' ? typeVendor : `${typeVendor} · ${name}`;
}

/** The display name of an account: the type's own for a blank name. */
export function accountDisplayName(typeDisplayName: string, name: string): string {
	return name === '' ? typeDisplayName : `${typeDisplayName} · ${name}`;
}

/** The registry adapter each live-named wrapper was made from, so an extra account is never built from a frozen name. */
const originals = new WeakMap<AgentAdapter, AgentAdapter>();

function nameLive(base: AgentAdapter, record: () => AccountRecord | undefined): Pick<AgentAdapter, 'accountName' | 'displayName' | 'vendor'> {
	const nameOf = (): string => record()?.name ?? '';
	return {
		get accountName() { return nameOf(); },
		get displayName() { return accountDisplayName(base.displayName, nameOf()); },
		get vendor() { return accountVendor(base.vendor, nameOf()); },
	};
}

/** The adapter of an agent's own sign-in, named by its stored record each time it is read. */
export function namedAdapter(base: AgentAdapter, record: () => AccountRecord | undefined): AgentAdapter {
	const original = originals.get(base) ?? base;
	const named = Object.defineProperties({ ...original }, Object.getOwnPropertyDescriptors(nameLive(original, record)));
	originals.set(named, original);
	return named;
}

/** A copy of the adapter that runs as one more account of the same agent, named by its stored record each time it is read. */
export function accountAdapter(base: AgentAdapter, key: string, record: () => AccountRecord | undefined): AgentAdapter {
	const original = originals.get(base) ?? base;
	return Object.defineProperties({
		...original,
		id: key,
		installId: typeIdOf(original),
		launch(ctx: LaunchContext): LaunchSpec {
			const spec = original.launch(ctx);
			const support = original.accounts;
			if (!support) {
				return spec;
			}
			const unsetEnv = [...(spec.unsetEnv ?? []), ...support.inheritedCredentials.filter(name => !(name in spec.env))];
			return { ...spec, env: { ...spec.env, ...support.environment(ctx.storageDir) }, unsetEnv };
		},
	}, Object.getOwnPropertyDescriptors(nameLive(original, record)));
}
/** The stored records of a type; an entry that cannot be used is dropped and reported. */
export function readAccounts(config: ConfigReader, typeId: string, warn: (message: string) => void = () => { }): AccountRecord[] {
	const current = config.get<unknown>(accountsKey(typeId));
	const legacy = current === undefined;
	const key = legacy ? legacyAccountsKey(typeId) : accountsKey(typeId);
	const stored = legacy ? config.get<unknown>(key) : current;
	if (!Array.isArray(stored)) {
		return [];
	}
	const records: AccountRecord[] = [];
	const ids = new Set<string>();
	const prefixes = new Set<string>();
	for (const entry of stored) {
		const record = entry as Partial<AccountRecord> | null;
		if (typeof record !== 'object' || record === null || typeof record.id !== 'string' || typeof record.name !== 'string') {
			warn(`An entry of acpHub.${key} is not an account and was ignored.`);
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
		const account = legacy ? legacyAccount({ id: record.id, name: record.name }, typeId) : currentAccount({ ...record, id: record.id, name: record.name }, warn);
		if (!account) {
			continue;
		}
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

function currentAccount(record: Partial<AccountRecord> & { id: string; name: string }, warn: (message: string) => void): AccountRecord | undefined {
	if (typeof record.prefix !== 'string' || !isValidPrefix(record.prefix)) {
		warn(`The account "${record.id}" does not have a valid prefix and was ignored.`);
		return undefined;
	}
	const aliases: string[] = [];
	for (const alias of Array.isArray(record.aliases) ? record.aliases as unknown[] : []) {
		if (typeof alias === 'string' && isValidPrefix(alias)) {
			aliases.push(alias);
		} else {
			warn(`An alias of the account "${record.id}" is not valid and was ignored.`);
		}
	}
	return { id: record.id, name: record.name, prefix: record.prefix, aliases };
}

/**
 * Copies the records of a type from the old key to the new one, where the new one is not set
 * yet. The old key is left as it is. What it writes is what {@link readAccounts} returns before it.
 */
export async function copyAccountsForward(options: {
	readonly typeIds: readonly string[];
	readonly config: ConfigReader;
	write(key: string, value: AccountRecord[]): Promise<void>;
	warn?: (message: string) => void;
}): Promise<void> {
	for (const typeId of options.typeIds) {
		if (options.config.get<unknown>(accountsKey(typeId)) === undefined && Array.isArray(options.config.get<unknown>(legacyAccountsKey(typeId)))) {
			await options.write(accountsKey(typeId), readAccounts(options.config, typeId, options.warn));
		}
	}
}
/** The extra accounts of a type: every record but the primary one. */
export function extraAccounts(records: readonly AccountRecord[], typeId: string): AccountRecord[] {
	return records.filter(record => record.id !== typeId);
}

/** Whether the adapter's account was added: only then is there a record of it. */
export function isAdded(adapter: AgentAdapter, config: ConfigReader): boolean {
	return readAccounts(config, typeIdOf(adapter)).some(record => record.id === adapter.id);
}

/**
 * Whether the agent serves: its account was added, its own switch is not `false`, and
 * neither is its type's account switch. An account being added has no record yet, so it
 * can sign in and read its usage without serving.
 */
export function isServing(adapter: AgentAdapter, config: ConfigReader): boolean {
	if (!isAdded(adapter, config) || config.get<boolean>(settingKey(adapter.id, 'enabled')) === false) {
		return false;
	}
	return config.get<boolean>(settingKey(typeIdOf(adapter), ACCOUNTS_ENABLED_KEY)) !== false;
}

/** The state key that records the one pass of {@link migratePrimaryAccounts}. */
export const PRIMARY_ACCOUNTS_MIGRATED = 'accounts.primaryMigrated';

/** The name an agent's own sign-in gets when it becomes an account on upgrade. */
export const MIGRATED_ACCOUNT_NAME = '';

/**
 * Before accounts were explicit, every installed agent served on its own sign-in. Once, a
 * type whose sign-in the store remembers as working gets a primary record, so an upgrade
 * keeps the agents that worked. A type nobody signed in to is left for Add account. The writes
 * start before this returns, so a store that applies them in memory first sees them at once.
 */
export function migratePrimaryAccounts(options: {
	readonly adapters: readonly AgentAdapter[];
	readonly config: ConfigReader;
	readonly state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): Promise<void> };
	write(key: string, value: AccountRecord[]): Promise<void>;
}): Promise<void> {
	const { adapters, config, state } = options;
	if (state.get<boolean>(PRIMARY_ACCOUNTS_MIGRATED) === true) {
		return Promise.resolve();
	}
	const writes: Promise<void>[] = [];
	for (const adapter of adapters) {
		if (isExtraAccount(adapter)) {
			continue;
		}
		const records = readAccounts(config, adapter.id);
		if (records.some(record => record.id === adapter.id) || state.get<boolean>(`signedIn.${adapter.id}`) !== true) {
			continue;
		}
		writes.push(options.write(accountsKey(adapter.id), [{ id: adapter.id, name: MIGRATED_ACCOUNT_NAME, prefix: adapter.id, aliases: [] }, ...records]));
	}
	writes.push(state.update(PRIMARY_ACCOUNTS_MIGRATED, true));
	return Promise.all(writes).then(() => undefined);
}
