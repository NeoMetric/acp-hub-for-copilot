import { describe, expect, it } from 'vitest';
import {
	type PrefixOwner,
	aliasesAfterRename,
	isLegacyDefaultName,
	isValidPrefix,
	legacyAccount,
	legacyProvider,
	nameProblem,
	nameShapeProblem,
	newAccountKey,
	prefixFor,
	resolveModel,
	resolvePrefix,
} from '../../src/core/accountNames';

function seq(...values: string[]): () => string {
	let i = 0;
	return () => values[i++] ?? values[values.length - 1];
}

function owner(extra: Partial<PrefixOwner> & { key: string }): PrefixOwner {
	return {
		kind: 'agent',
		group: 'claude',
		base: 'claude',
		name: '',
		displayName: 'Claude',
		prefix: extra.key,
		aliases: [],
		...extra,
	};
}

const owners: PrefixOwner[] = [
	owner({ key: 'claude' }),
	owner({ key: 'claude-k1', name: 'Work', displayName: 'Claude · Work', prefix: 'claude-work', aliases: ['claude-personal'] }),
	owner({ key: 'codex', group: 'codex', base: 'codex', displayName: 'Codex', prefix: 'codex' }),
];
const reserved = new Set(['claude', 'codex', 'opencode']);

describe('prefixFor and shape', () => {
	it('builds prefixes from the base and slug', () => {
		expect(prefixFor('claude', '')).toBe('claude');
		expect(prefixFor('claude', ' My  Team - 2 ')).toBe('claude-my-team-2');
	});

	it('checks name shape', () => {
		expect(nameShapeProblem('')).toBeUndefined();
		expect(nameShapeProblem('Work 2')).toBeUndefined();
		for (const bad of ['x'.repeat(21), 'a/b', '-', '-work', 'work-']) {
			expect(nameShapeProblem(bad)).toBeDefined();
		}
	});

	it('validates stored prefixes by shape only', () => {
		for (const ok of ['anthropic', 'ant-work']) {
			expect(isValidPrefix(ok)).toBe(true);
		}
		for (const bad of ['', '-a', 'A', 'a/b']) {
			expect(isValidPrefix(bad)).toBe(false);
		}
	});
});

describe('newAccountKey and legacy names', () => {
	it('skips taken keys', () => {
		expect(newAccountKey('claude', new Set(['claude-aaaaaa']), seq('aaaaaa', 'bbbbbb'))).toBe('claude-bbbbbb');
		expect(newAccountKey('claude', new Set())).toMatch(/^claude-[a-z0-9]{6}$/);
	});

	it('recognises the legacy default name', () => {
		expect(isLegacyDefaultName(' DEFAULT ')).toBe(true);
		expect(isLegacyDefaultName('Defaults')).toBe(false);
	});
});

describe('resolvePrefix', () => {
	it('prefers a current prefix over an alias', () => {
		const shadow = owner({ key: 'codex', group: 'codex', base: 'codex', prefix: 'codex', aliases: ['claude-work'] });
		const hit = resolvePrefix([shadow, ...owners], 'claude-work');
		expect(hit?.owner.key).toBe('claude-k1');
		expect(hit?.viaAlias).toBe(false);
	});

	it('resolves an alias alone', () => {
		const hit = resolvePrefix(owners, 'claude-personal');
		expect(hit?.owner.key).toBe('claude-k1');
		expect(hit?.viaAlias).toBe(true);
	});

	it('returns undefined for unknown prefixes', () => {
		expect(resolvePrefix(owners, 'nope')).toBeUndefined();
	});
});

describe('resolveModel', () => {
	it('splits on the first slash and resolves by prefix', () => {
		const hit = resolveModel(owners, 'claude-work/opus');
		expect(hit?.owner.key).toBe('claude-k1');
		expect(hit?.model).toBe('opus');
		expect(resolveModel(owners, 'claude/anthropic/claude')?.model).toBe('anthropic/claude');
	});

	it('resolves by account key and ignores the prefix', () => {
		const hit = resolveModel(owners, 'x/opus', 'claude-k1');
		expect(hit?.owner.key).toBe('claude-k1');
		expect(hit?.model).toBe('opus');
	});

	it('does not fall back to the prefix when the account is gone', () => {
		expect(resolveModel(owners, 'claude-work/opus', 'gone-key')).toBeUndefined();
	});

	it('needs a prefix and a model', () => {
		expect(resolveModel(owners, 'opus')).toBeUndefined();
		expect(resolveModel(owners, '/opus')).toBeUndefined();
		expect(resolveModel(owners, 'claude/')).toBeUndefined();
	});
});

describe('nameProblem', () => {
	const base = { owners, group: 'claude', base: 'claude', typeName: 'Claude', reserved };

	it('allows one default per group', () => {
		expect(nameProblem({ ...base, name: '' })).toMatch(/already has a default account/);
		expect(nameProblem({ ...base, name: '', self: 'claude' })).toBeUndefined();
	});

	it('refuses a name already used in the group', () => {
		expect(nameProblem({ ...base, name: 'work' })).toMatch(/already/);
	});

	it('refuses a prefix still held as an alias', () => {
		const problem = nameProblem({ ...base, name: 'Personal' });
		expect(problem).toMatch(/still reaches/);
		expect(problem).toContain('Claude · Work');
	});

	it('lets an account rename back to its own alias', () => {
		expect(nameProblem({ ...base, name: 'Personal', self: 'claude-k1' })).toBeUndefined();
	});

	it('allows changing only the case', () => {
		expect(nameProblem({ ...base, name: 'WORK', self: 'claude-k1' })).toBeUndefined();
	});

	it('refuses reserved prefixes other than the own base', () => {
		const provider = { owners, group: 'opencode-go', base: 'opencode', typeName: 'OpenCode Go' };
		expect(nameProblem({ ...provider, name: 'x', reserved: new Set(['opencode-x']) })).toBeDefined();
		expect(nameProblem({ ...provider, name: '', reserved })).toBeUndefined();
		expect(nameProblem({ ...provider, name: 'a', reserved: new Set(['opencode', 'opencode-a']) })).toBeDefined();
	});

	it('refuses a prefix another account holds', () => {
		expect(nameProblem({ ...base, group: 'other', name: 'work' })).toBeDefined();
	});
});

describe('aliasesAfterRename', () => {
	it('tracks the previous prefix as an alias', () => {
		expect(aliasesAfterRename({ prefix: 'claude-personal', aliases: [] }, 'claude-work')).toEqual(['claude-personal']);
	});

	it('drops the alias when renaming back', () => {
		expect(aliasesAfterRename({ prefix: 'claude-work', aliases: ['claude-personal'] }, 'claude-personal')).toEqual(['claude-work']);
	});

	it('adds nothing when the prefix is unchanged', () => {
		expect(aliasesAfterRename({ prefix: 'claude-work', aliases: [] }, 'claude-work')).toEqual([]);
	});
});

describe('legacy conversion', () => {
	it('blanks the name only for the default account', () => {
		expect(legacyAccount({ id: 'claude', name: 'Default' }, 'claude')).toEqual({ id: 'claude', name: '', prefix: 'claude', aliases: [] });
		expect(legacyAccount({ id: 'claude-default', name: 'Default' }, 'claude').name).toBe('Default');
		expect(legacyAccount({ id: 'claude', name: 'Personal' }, 'claude').name).toBe('Personal');
	});

	it('converts providers and keeps other fields', () => {
		const out = legacyProvider({ id: 'opencode', type: 'opencode-go', label: 'Default', baseUrl: 'u' }, 'opencode');
		expect(out).toMatchObject({ label: '', prefix: 'opencode', aliases: [], baseUrl: 'u' });
	});
});
