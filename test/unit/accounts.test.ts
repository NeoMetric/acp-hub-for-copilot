import { describe, expect, it } from 'vitest';
import type { AgentAdapter, LaunchContext } from '../../src/core/adapter';
import { PRIMARY_ACCOUNTS_MIGRATED, accountAdapter, accountId, accountVendor, accountsSupported, copyAccountsForward, extraAccounts, isExtraAccount, isServing, namedAdapter, migratePrimaryAccounts, readAccounts, validateAccountName } from '../../src/core/accounts';

function adapter(id: string, extra: Partial<AgentAdapter> = {}): AgentAdapter {
	return {
		id,
		displayName: `Agent ${id}`,
		vendor: `acphub-${id}`,
		install: { kind: 'download', version: '1', find: async () => undefined, install: async () => '' },
		launch: () => ({ command: id, args: [], env: {} }),
		auth: [],
		settings: [],
		modelPolicy: {} as AgentAdapter['modelPolicy'],
		...extra,
	};
}

const ctx: LaunchContext = { entryPath: 'e', installDir: '', storageDir: 'S', settings: {}, workspaceFolder: '.' };

function rec(id: string, name: string) {
	return { id, name, prefix: id, aliases: [] as string[] };
}

function config(values: Record<string, unknown>) {
	return { get: <T>(name: string) => values[name] as T | undefined };
}

describe('accounts', () => {
	it('derives the id from the name', () => {
		expect(accountId('claude', 'Work')).toBe('claude-work');
		expect(accountId('claude', 'My  Team - 2')).toBe('claude-my-team-2');
	});

	it('refuses a name whose id is taken', () => {
		const existing = [{ id: 'claude-work', name: 'Work' }];
		const taken = new Set(['claude', 'codex', 'claude-work']);
		expect(validateAccountName('work', existing, taken, 'claude')).toMatch(/already/);
		expect(validateAccountName('WORK ', existing, taken, 'claude')).toMatch(/already/);
		// Every account, the first one included, is added by name, so "Default" is a name like any other.
		expect(validateAccountName('Default', [], taken, 'claude')).toBeUndefined();
		expect(validateAccountName('a/b', [], taken, 'claude')).toBeDefined();
		expect(validateAccountName('x'.repeat(21), [], taken, 'claude')).toBeDefined();
		expect(validateAccountName('', [], taken, 'claude')).toBeDefined();
		expect(validateAccountName('Team 2', [], taken, 'claude')).toBeUndefined();
	});

	it('copies an adapter as an account', () => {
		const base = adapter('claude', { accounts: { environment: dir => ({ CFG: `${dir}/cfg` }), inheritedCredentials: ['KEY'] } });
		const record = { id: 'claude-k1', name: 'Work', prefix: 'claude-work', aliases: [] as string[] };
		const copy = accountAdapter(base, 'claude-k1', () => record);
		expect(copy).toMatchObject({ id: 'claude-k1', installId: 'claude', accountName: 'Work', displayName: `${base.displayName} · Work`, vendor: `${base.vendor} · Work` });
		const spec = copy.launch(ctx);
		expect(spec.env.CFG).toBe('S/cfg');
		expect(spec.unsetEnv).toEqual(['KEY']);
	});

	it('reads the name live, so a rename shows at once and a blank name gives the base names', () => {
		const base = adapter('claude');
		const record = { id: 'claude-k1', name: 'Work', prefix: 'claude-work', aliases: [] as string[] };
		const copy = accountAdapter(base, 'claude-k1', () => record);
		record.name = '';
		expect(copy).toMatchObject({ accountName: '', displayName: base.displayName, vendor: base.vendor });
		record.name = 'Home';
		expect(copy.displayName).toBe(`${base.displayName} · Home`);
		expect(accountVendor('v', '')).toBe('v');
	});

	it('flags an extra account explicitly, whatever its name', () => {
		const base = adapter('claude');
		const primary = { id: 'claude', name: '', prefix: 'claude', aliases: [] as string[] };
		expect(isExtraAccount(base)).toBe(false);
		expect(isExtraAccount(namedAdapter(base, () => primary))).toBe(false);
		expect(isExtraAccount(accountAdapter(base, 'claude-k1', () => ({ ...primary, id: 'claude-k1', name: '' })))).toBe(true);
	});

	it('names the primary account live and keeps extras built from the original base', () => {
		const base = adapter('claude', { accounts: { environment: () => ({}), inheritedCredentials: [] } });
		const primary = { id: 'claude', name: 'Personal', prefix: 'claude', aliases: [] as string[] };
		const named = namedAdapter(base, () => primary);
		expect(named.displayName).toBe(`${base.displayName} · Personal`);
		primary.name = '';
		expect(named.displayName).toBe(base.displayName);
		expect(accountsSupported(named, 'win32')).toBe(true);
		primary.name = 'Personal';
		expect(accountAdapter(named, 'claude-k1', () => ({ id: 'claude-k1', name: 'Work', prefix: 'claude-work', aliases: [] })).displayName).toBe(`${base.displayName} · Work`);
	});

	it('keeps a credential the account set itself', () => {
		const base = adapter('claude', { launch: () => ({ command: 'c', args: [], env: { KEY: 'saved' } }), accounts: { environment: () => ({}), inheritedCredentials: ['KEY'] } });
		const spec = accountAdapter(base, 'claude-work', () => ({ id: 'claude-work', name: 'Work', prefix: 'claude-work', aliases: [] })).launch(ctx);
		expect(spec.env.KEY).toBe('saved');
		expect(spec.unsetEnv ?? []).not.toContain('KEY');
	});

	it('supports accounts only on Windows, for a base adapter that declares them', () => {
		const base = adapter('claude', { accounts: { environment: () => ({}), inheritedCredentials: [] } });
		expect(accountsSupported(base, 'win32')).toBe(true);
		expect(accountsSupported(base, 'darwin')).toBe(false);
		expect(accountsSupported(adapter('google'), 'win32')).toBe(false);
		expect(accountsSupported(accountAdapter(base, 'claude-w', () => ({ id: 'claude-w', name: 'W', prefix: 'claude-w', aliases: [] })), 'win32')).toBe(false);
	});

	it('serves only when the account was added and it and its type are both on', () => {
		const base = adapter('claude');
		const copy = accountAdapter(base, 'claude-work', () => ({ id: 'claude-work', name: 'Work', prefix: 'claude-work', aliases: [] }));
		const added = { 'agentAccounts.claude': [rec('claude', 'Personal'), rec('claude-work', 'Work')] };
		expect(isServing(copy, config(added))).toBe(true);
		expect(isServing(base, config(added))).toBe(true);
		expect(isServing(copy, config({ ...added, 'agents.claude-work.enabled': false }))).toBe(false);
		expect(isServing(copy, config({ ...added, 'agents.claude.accountsEnabled': false }))).toBe(false);
		expect(isServing(base, config({ ...added, 'agents.claude.accountsEnabled': false }))).toBe(false);
		expect(isServing(base, config({ ...added, 'agents.claude.enabled': false }))).toBe(false);
	});

	it('does not serve an account that is still being added', () => {
		const base = adapter('claude');
		expect(isServing(base, config({}))).toBe(false);
		expect(isServing(accountAdapter(base, 'claude-work', () => ({ id: 'claude-work', name: 'Work', prefix: 'claude-work', aliases: [] })), config({ 'agentAccounts.claude': [rec('claude', 'Personal')] }))).toBe(false);
	});

	it('keeps an agent that was signed in as its first account, once', async () => {
		const values: Record<string, unknown> = { 'agentAccounts.codex': [rec('codex-work', 'Default')] };
		const state = new Map<string, unknown>([['signedIn.claude', true], ['signedIn.codex', true], ['signedIn.google', false]]);
		const store = { get: <T>(key: string) => state.get(key) as T | undefined, update: async (key: string, value: unknown) => { state.set(key, value); } };
		const options = {
			adapters: [adapter('claude'), adapter('codex'), adapter('google')],
			config: config(values),
			state: store,
			write: async (key: string, value: unknown) => { values[key] = value; },
		};

		await migratePrimaryAccounts(options);

		expect(values['agentAccounts.claude']).toEqual([rec('claude', '')]);
		expect(values['agentAccounts.codex']).toEqual([rec('codex', ''), rec('codex-work', 'Default')]);
		expect(values['agentAccounts.google']).toBeUndefined();
		expect(values['accounts.claude']).toBeUndefined();
		expect(state.get(PRIMARY_ACCOUNTS_MIGRATED)).toBe(true);

		delete values['agentAccounts.claude'];
		await migratePrimaryAccounts(options);
		expect(values['agentAccounts.claude']).toBeUndefined();
	});

	describe('legacy records', () => {
		const fixtures: Record<string, { stored: unknown[]; expected: unknown[]; warnings?: RegExp }> = {
			B: {
				stored: [{ id: 'claude', name: 'Default' }, { id: 'claude-work', name: 'Work' }],
				expected: [rec('claude', ''), rec('claude-work', 'Work')],
			},
			C: { stored: [{ id: 'claude', name: 'Personal' }], expected: [rec('claude', 'Personal')] },
			D: { stored: [{ id: 'claude-default', name: 'Default' }], expected: [rec('claude-default', 'Default')] },
			E: { stored: [{ id: 5, name: 'Bad' }, { id: 'claude-work', name: 'Work' }], expected: [rec('claude-work', 'Work')], warnings: /is not an account/ },
		};

		for (const [label, fixture] of Object.entries(fixtures)) {
			it(`reads and copies forward fixture ${label} identically, leaving the old key alone`, async () => {
				const values: Record<string, unknown> = { 'accounts.claude': fixture.stored };
				const warnings: string[] = [];
				const written: string[] = [];
				const before = readAccounts(config(values), 'claude');
				await copyAccountsForward({
					typeIds: ['claude'],
					config: config(values),
					write: async (key, value) => { written.push(key); values[key] = value; },
					warn: message => warnings.push(message),
				});
				expect(written).toEqual(['agentAccounts.claude']);
				expect(values['agentAccounts.claude']).toEqual(fixture.expected);
				expect(before).toEqual(fixture.expected);
				expect(readAccounts(config(values), 'claude')).toEqual(fixture.expected);
				expect(values['accounts.claude']).toBe(fixture.stored);
				if (fixture.warnings) {
					expect(warnings.some(message => fixture.warnings!.test(message))).toBe(true);
				}
			});
		}

		it('writes nothing for a type whose new key exists, and reads the new key', async () => {
			const values: Record<string, unknown> = { 'accounts.claude': [{ id: 'claude-work', name: 'Work' }], 'agentAccounts.claude': [rec('claude', 'Mine')] };
			const written: string[] = [];
			await copyAccountsForward({ typeIds: ['claude', 'codex'], config: config(values), write: async key => { written.push(key); } });
			expect(written).toEqual([]);
			expect(readAccounts(config(values), 'claude')).toEqual([rec('claude', 'Mine')]);
		});

		it('adds the primary record after copy-forward when the agent was signed in', async () => {
			const values: Record<string, unknown> = {};
			const state = new Map<string, unknown>([['signedIn.claude', true]]);
			await migratePrimaryAccounts({
				adapters: [adapter('claude')],
				config: config(values),
				state: { get: <T>(key: string) => state.get(key) as T | undefined, update: async (key, value) => { state.set(key, value); } },
				write: async (key, value) => { values[key] = value; },
			});
			expect(values['agentAccounts.claude']).toEqual([rec('claude', '')]);
		});
	});

	describe('current records', () => {
		it('accepts a prefix that does not start with the type id', () => {
			const records = readAccounts(config({ 'agentAccounts.claude': [{ id: 'claude', name: '', prefix: 'anthropic', aliases: ['ant'] }] }), 'claude');
			expect(records).toEqual([{ id: 'claude', name: '', prefix: 'anthropic', aliases: ['ant'] }]);
		});

		it('drops a record with an invalid prefix, an invalid alias, or a repeated prefix', () => {
			const warnings: string[] = [];
			const records = readAccounts(config({
				'agentAccounts.claude': [
					{ id: 'claude', name: '', prefix: 'Bad Prefix', aliases: [] },
					{ id: 'claude-a', name: 'A', prefix: 'claude-a', aliases: ['ok', 'No/Good'] },
					{ id: 'claude-b', name: 'B', prefix: 'claude-a', aliases: [] },
				],
			}), 'claude', message => warnings.push(message));
			expect(records).toEqual([{ id: 'claude-a', name: 'A', prefix: 'claude-a', aliases: ['ok'] }]);
			expect(warnings).toHaveLength(3);
			expect(warnings.some(message => /listed twice/.test(message))).toBe(true);
		});
	});
	it('reads the primary record, whose id is the type id, beside the extra ones', () => {
		const records = readAccounts(config({ 'agentAccounts.claude': [rec('claude', 'Personal'), rec('claude-work', 'Work')] }), 'claude');
		expect(records.map(record => record.id)).toEqual(['claude', 'claude-work']);
		expect(extraAccounts(records, 'claude').map(record => record.id)).toEqual(['claude-work']);
	});

	it('drops malformed, foreign, slashed and repeated records with a warning each', () => {
		const warnings: string[] = [];
		const records = readAccounts(config({
			'agentAccounts.claude': [
				rec('claude-work', 'Work'),
				rec('claude-work', 'Work again'),
				{ id: 'codex-home', name: 'Home' },
				{ id: 'claude-a/b', name: 'Slash' },
				{ id: 'claude-..\\..\\x', name: 'Back' },
				{ id: 'claude-..', name: 'Dots' },
				{ id: 'claude-Work2', name: 'Upper' },
				{ id: 5, name: 'Bad' },
				'text',
				rec('claude-team', 'Team'),
			],
		}), 'claude', message => warnings.push(message));
		expect(records).toEqual([rec('claude-work', 'Work'), rec('claude-team', 'Team')]);
		expect(warnings).toHaveLength(8);
		expect(readAccounts(config({}), 'claude')).toEqual([]);
	});
});
