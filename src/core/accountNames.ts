/** Naming rules for accounts and providers. No imports: bundled into the server, the dashboard and the extension. */

export const MAX_NAME_LENGTH = 20;

const ID_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KEY_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function slugOf(name: string): string {
	return name.trim().toLowerCase().replace(/[ -]+/g, '-');
}

export function prefixFor(base: string, name: string): string {
	const slug = slugOf(name);
	return slug ? `${base}-${slug}` : base;
}

/** Shape only; '' is allowed. */
export function nameShapeProblem(name: string): string | undefined {
	const trimmed = name.trim();
	if (!trimmed) {
		return undefined;
	}
	if (trimmed.length > MAX_NAME_LENGTH) {
		return `Use at most ${MAX_NAME_LENGTH} characters.`;
	}
	if (!/^[A-Za-z0-9 -]+$/.test(trimmed)) {
		return 'Use only letters, digits, spaces and hyphens.';
	}
	if (!/[A-Za-z0-9]/.test(trimmed)) {
		return 'Include at least one letter or digit.';
	}
	if (/^-|-$/.test(slugOf(trimmed))) {
		return 'Do not start or end the name with a hyphen.';
	}
	return undefined;
}

/** Whether a stored prefix or alias is usable: ID_SHAPE only, any base. */
export function isValidPrefix(prefix: string): boolean {
	return ID_SHAPE.test(prefix);
}

function randomSuffix(): string {
	const bytes = new Uint8Array(6);
	globalThis.crypto.getRandomValues(bytes);
	return Array.from(bytes, byte => KEY_CHARS[byte % KEY_CHARS.length]).join('');
}

export function newAccountKey(base: string, taken: ReadonlySet<string>, random: () => string = randomSuffix): string {
	for (;;) {
		const key = `${base}-${random()}`;
		if (!taken.has(key)) {
			return key;
		}
	}
}

export function isLegacyDefaultName(name: string): boolean {
	return name.trim().toLowerCase() === 'default';
}

export interface PrefixOwner {
	readonly key: string;
	readonly kind: 'agent' | 'provider';
	/** Agent type id or provider type. */
	readonly group: string;
	/** typeId or idPrefix. */
	readonly base: string;
	readonly name: string;
	readonly displayName: string;
	readonly prefix: string;
	readonly aliases: readonly string[];
}

export function resolvePrefix(owners: readonly PrefixOwner[], prefix: string): { owner: PrefixOwner; viaAlias: boolean } | undefined {
	const current = owners.find(owner => owner.prefix === prefix);
	if (current) {
		return { owner: current, viaAlias: false };
	}
	const aliased = owners.find(owner => owner.aliases.includes(prefix));
	return aliased ? { owner: aliased, viaAlias: true } : undefined;
}

/** With `account`, the key decides and the prefix is ignored; a missing key never falls back to the prefix. */
export function resolveModel(owners: readonly PrefixOwner[], model: string, account?: string): { owner: PrefixOwner; model: string; viaAlias: boolean } | undefined {
	const slash = model.indexOf('/');
	if (slash <= 0 || slash === model.length - 1) {
		return undefined;
	}
	const rest = model.slice(slash + 1);
	if (account !== undefined) {
		const owner = owners.find(candidate => candidate.key === account);
		return owner ? { owner, model: rest, viaAlias: false } : undefined;
	}
	const hit = resolvePrefix(owners, model.slice(0, slash));
	return hit ? { owner: hit.owner, model: rest, viaAlias: hit.viaAlias } : undefined;
}

export function nameProblem(input: {
	owners: readonly PrefixOwner[];
	self?: string;
	group: string;
	base: string;
	typeName: string;
	name: string;
	reserved: ReadonlySet<string>;
}): string | undefined {
	const shape = nameShapeProblem(input.name);
	if (shape) {
		return shape;
	}
	const others = input.owners.filter(owner => owner.key !== input.self);
	const inGroup = others.filter(owner => owner.group === input.group);
	const trimmed = input.name.trim();
	if (!trimmed) {
		const holder = inGroup.find(owner => !owner.name.trim());
		if (holder) {
			return `${input.typeName} already has a default account (${holder.displayName}).`;
		}
	} else {
		const same = inGroup.find(owner => owner.name.trim().toLowerCase() === trimmed.toLowerCase());
		if (same) {
			return `${input.typeName} already has an account named ${same.name.trim()}.`;
		}
	}
	const prefix = prefixFor(input.base, input.name);
	if (prefix !== input.base && input.reserved.has(prefix)) {
		return `\`${prefix}/\` is already used. Choose another name.`;
	}
	const sameOwner = others.find(owner => owner.prefix === prefix);
	if (sameOwner) {
		return `\`${prefix}/\` is already used by ${sameOwner.displayName}. Choose another name.`;
	}
	const aliasOwner = others.find(owner => owner.aliases.includes(prefix));
	if (aliasOwner) {
		return `\`${prefix}/\` still reaches ${aliasOwner.displayName}. Remove that old prefix there first, or choose another name.`;
	}
	return undefined;
}

/** The previous prefix becomes an alias; the new prefix stops being one. */
export function aliasesAfterRename(current: { prefix: string; aliases: readonly string[] }, newPrefix: string): string[] {
	const aliases = current.aliases.filter(alias => alias !== newPrefix);
	if (current.prefix !== newPrefix && !aliases.includes(current.prefix)) {
		aliases.push(current.prefix);
	}
	return aliases;
}

export function legacyAccount(record: { id: string; name: string }, typeId: string): { id: string; name: string; prefix: string; aliases: string[] } {
	const blank = record.id === typeId && isLegacyDefaultName(record.name);
	return { ...record, name: blank ? '' : record.name, prefix: record.id, aliases: [] };
}

export function legacyProvider<T extends { id: string; label: string }>(record: T, idPrefix: string): T & { prefix: string; aliases: string[] } {
	const blank = record.id === idPrefix && isLegacyDefaultName(record.label);
	return { ...record, label: blank ? '' : record.label, prefix: record.id, aliases: [] };
}
