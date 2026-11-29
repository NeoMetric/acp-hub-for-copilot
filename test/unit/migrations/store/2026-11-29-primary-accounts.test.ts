import { describe, expect, it } from 'vitest';
import migration from '../../../../migrations/store/2026-11-29-primary-accounts';
import { fakeStore } from './fakeContext';

function rec(id: string, name: string) {
	return { id, name, prefix: id, aliases: [] as string[] };
}

describe('2026-11-29-primary-accounts', () => {
	it('keeps an agent that was signed in as its first account, once', async () => {
		const store = fakeStore({
			config: { 'agentAccounts.codex': [rec('codex-work', 'Default')] },
			state: { 'signedIn.claude': true, 'signedIn.codex': true, 'signedIn.google': false },
		});

		await migration.up(store.context);

		expect(store.config.get('agentAccounts.claude')).toEqual([rec('claude', '')]);
		expect(store.config.get('agentAccounts.codex')).toEqual([rec('codex', ''), rec('codex-work', 'Default')]);
		expect(store.config.get('agentAccounts.google')).toBeUndefined();
		expect(store.config.get('accounts.claude')).toBeUndefined();
		expect(store.state.get('accounts.primaryMigrated')).toBe(true);

		store.config.delete('agentAccounts.claude');
		await migration.up(store.context);
		expect(store.config.get('agentAccounts.claude')).toBeUndefined();
	});

	it('adds the primary record when the agent was signed in and has no record yet', async () => {
		const store = fakeStore({ state: { 'signedIn.claude': true } });
		await migration.up(store.context);
		expect(store.config.get('agentAccounts.claude')).toEqual([rec('claude', '')]);
	});

	it('skips when its old marker is set', async () => {
		const store = fakeStore({ state: { 'accounts.primaryMigrated': true, 'signedIn.claude': true } });
		await migration.up(store.context);
		expect(store.configWrites).toEqual([]);
		expect(store.stateWrites).toEqual([]);
	});
});
