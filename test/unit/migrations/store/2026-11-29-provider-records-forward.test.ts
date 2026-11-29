import { describe, expect, it } from 'vitest';
import migration from '../../../../migrations/store/2026-11-29-provider-records-forward';
import { fakeStore } from './fakeContext';

const LEGACY = [
	{ id: 'opencode', type: 'opencode-go', label: 'Default', headers: { a: 'b' } },
	{ id: 'opencode-work', type: 'opencode-go', label: 'Work' },
	{ id: 'openrouter', type: 'openrouter', label: 'Main' },
];
const MIGRATED = [
	{ id: 'opencode', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [], headers: { a: 'b' } },
	{ id: 'opencode-work', type: 'opencode-go', label: 'Work', prefix: 'opencode-work', aliases: [] },
	{ id: 'openrouter', type: 'openrouter', label: 'Main', prefix: 'openrouter', aliases: [] },
];

describe('2026-11-29-provider-records-forward', () => {
	it('copies forward to the new key only, and never writes the old one', async () => {
		const store = fakeStore({ config: { providers: LEGACY } });
		await migration.up(store.context);
		expect(store.configWrites).toEqual(['providerAccounts']);
		expect(store.config.get('providerAccounts')).toEqual(MIGRATED);
		expect(store.config.get('providers')).toBe(LEGACY);
	});

	it('does not copy when the new key is set or there is nothing to copy', async () => {
		const set = fakeStore({ config: { providers: LEGACY, providerAccounts: [] } });
		await migration.up(set.context);
		const none = fakeStore();
		await migration.up(none.context);
		expect(set.configWrites).toEqual([]);
		expect(none.configWrites).toEqual([]);
	});

	it('reads the old records defensively', async () => {
		const store = fakeStore({
			config: {
				providers: [
					{ id: 'opencode-work', type: 'opencode-go', label: 'work' },
					{ id: 'opencode-work', type: 'opencode-go', label: 'work' },
					{ id: 'openrouter-x', type: 'opencode-go', label: 'x' },
					{ id: 'zz-a', type: 'nope', label: 'a' },
					'junk',
				],
			},
		});
		await migration.up(store.context);
		expect((store.config.get('providerAccounts') as Array<{ id: string }>).map(record => record.id)).toEqual(['opencode-work']);
		expect(store.logs.filter(entry => entry.level === 'warn')).toHaveLength(4);
	});

	it('drops stored headers that fail validation, keeping the record', async () => {
		const store = fakeStore({ config: { providers: [{ id: 'opencode-work', type: 'opencode-go', label: 'work', headers: { authorization: 'x' } }] } });
		await migration.up(store.context);
		const records = store.config.get('providerAccounts') as Array<{ headers?: unknown }>;
		expect(records).toHaveLength(1);
		expect(records[0].headers).toBeUndefined();
		expect(store.logs.filter(entry => entry.level === 'warn')).toHaveLength(1);
	});

	it('keeps valid headers and base url', async () => {
		const store = fakeStore({ config: { providers: [{ id: 'openrouter-a', type: 'openrouter', label: 'a', baseUrl: 'https://x.test/v1', headers: { 'X-Org': 'acme' } }] } });
		await migration.up(store.context);
		expect((store.config.get('providerAccounts') as unknown[])[0]).toMatchObject({ baseUrl: 'https://x.test/v1', headers: { 'X-Org': 'acme' } });
	});
});
