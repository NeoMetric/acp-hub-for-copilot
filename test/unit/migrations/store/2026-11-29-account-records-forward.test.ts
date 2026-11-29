import { describe, expect, it } from 'vitest';
import migration from '../../../../migrations/store/2026-11-29-account-records-forward';
import { fakeStore } from './fakeContext';

function rec(id: string, name: string) {
	return { id, name, prefix: id, aliases: [] as string[] };
}

describe('2026-11-29-account-records-forward', () => {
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
		it(`copies forward fixture ${label}, leaving the old key alone`, async () => {
			const store = fakeStore({ config: { 'accounts.claude': fixture.stored } });
			await migration.up(store.context);
			expect(store.configWrites).toEqual(['agentAccounts.claude']);
			expect(store.config.get('agentAccounts.claude')).toEqual(fixture.expected);
			expect(store.config.get('accounts.claude')).toBe(fixture.stored);
			if (fixture.warnings) {
				expect(store.logs.some(entry => entry.level === 'warn' && fixture.warnings!.test(entry.message))).toBe(true);
			}
		});
	}

	it('writes nothing for a type whose new key exists', async () => {
		const store = fakeStore({ config: { 'accounts.claude': [{ id: 'claude-work', name: 'Work' }], 'agentAccounts.claude': [rec('claude', 'Mine')] } });
		await migration.up(store.context);
		expect(store.configWrites).toEqual([]);
		expect(store.config.get('agentAccounts.claude')).toEqual([rec('claude', 'Mine')]);
	});

	it('copies every type that has an old key, and runs again without writing', async () => {
		const store = fakeStore({ config: { 'accounts.claude': [{ id: 'claude', name: 'Default' }], 'accounts.codex': [{ id: 'codex-a', name: 'A' }] } });
		await migration.up(store.context);
		expect(store.configWrites).toEqual(['agentAccounts.claude', 'agentAccounts.codex']);
		await migration.up(store.context);
		expect(store.configWrites).toHaveLength(2);
	});
});
