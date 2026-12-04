import { describe, expect, it, vi } from 'vitest';
import { PlanUsage, type PlanUsageAccount, type PlanUsageState } from '../../src/engine/usage/planUsage';

const NOW = 1_000_000;

function account(id: string, state: PlanUsageState | Record<string, unknown>, canRefresh = true) {
	const refresh = vi.fn(() => new Promise<void>(() => { }));
	const fake: PlanUsageAccount = {
		id, name: `Name ${id}`, kind: 'agent',
		state: () => state as PlanUsageState,
		canRefresh: () => canRefresh,
		refresh,
	};
	return { fake, refresh };
}

function reader(accounts: readonly PlanUsageAccount[], log = vi.fn()) {
	return { usage: new PlanUsage({ accounts: () => accounts, log, now: () => NOW }), log };
}

const windows = [{ label: '5h', usedPercent: 40, resetsAt: '2026-12-04T20:00:00Z' }];

describe('PlanUsage', () => {
	it('lists every account in order with windows, note and age', () => {
		const a = account('a', { status: 'ok', reading: { windows, note: 'Pro' }, fetchedAt: 990_000 });
		const b = account('b', { status: 'idle' });
		const { usage } = reader([a.fake, b.fake]);
		const entries = usage.read();
		expect(entries.map(entry => entry.account)).toEqual(['a', 'b']);
		expect(entries[0]).toEqual({ account: 'a', name: 'Name a', kind: 'agent', status: 'ok', windows, note: 'Pro', ageSeconds: 10 });
	});

	it('never carries cache figures', () => {
		const a = account('a', { status: 'ok', reading: { windows }, fetchedAt: 990_000, extraWindows: [{ label: 'x', usedPercent: 1 }], lastModelCall: {}, cacheMisses: {} });
		const [entry] = reader([a.fake]).usage.read();
		const keys = Object.keys(entry);
		for (const key of ['extraWindows', 'lastModelCall', 'cacheMisses']) {
			expect(keys).not.toContain(key);
		}
	});

	it('reports signedOut when the last read proved the account signed out', () => {
		const a = account('a', { status: 'error', error: 'x', signedIn: false });
		const [entry] = reader([a.fake]).usage.read();
		expect(entry.status).toBe('signedOut');
	});

	it('reports idle with no windows for an account never read', () => {
		const a = account('a', { status: 'idle' });
		const [entry] = reader([a.fake]).usage.read();
		expect(entry).toMatchObject({ status: 'idle', windows: [] });
		expect(entry).not.toHaveProperty('ageSeconds');
	});

	it('returns without waiting for a refresh, and starts one only for a stale or missing reading it may refresh', () => {
		const fresh = account('fresh', { status: 'ok', reading: { windows }, fetchedAt: 950_000 });
		const stale = account('stale', { status: 'ok', reading: { windows }, fetchedAt: 900_000 });
		const missing = account('missing', { status: 'idle' });
		const blocked = account('blocked', { status: 'ok', reading: { windows }, fetchedAt: 900_000 }, false);
		const entries = reader([fresh.fake, stale.fake, missing.fake, blocked.fake]).usage.read();
		expect(entries).toHaveLength(4);
		expect(fresh.refresh).not.toHaveBeenCalled();
		expect(stale.refresh).toHaveBeenCalledTimes(1);
		expect(missing.refresh).toHaveBeenCalledTimes(1);
		expect(blocked.refresh).not.toHaveBeenCalled();
	});

	it('does not start a second refresh while one is loading', () => {
		const a = account('a', { status: 'loading' });
		reader([a.fake]).usage.read();
		expect(a.refresh).not.toHaveBeenCalled();
	});

	it('filters to the given ids and reports an unknown id', () => {
		const a = account('a', { status: 'idle' });
		const b = account('b', { status: 'ok', reading: { windows }, fetchedAt: 990_000 });
		const entries = reader([a.fake, b.fake]).usage.read(['b', 'nope']);
		expect(entries).toEqual([
			{ account: 'b', name: 'Name b', kind: 'agent', status: 'ok', windows, ageSeconds: 10 },
			{ account: 'nope', status: 'unknown', windows: [] },
		]);
	});

	it('logs a refresh that fails, never throws', async () => {
		const a = account('a', { status: 'idle' });
		a.refresh.mockRejectedValue(new Error('boom'));
		const { usage, log } = reader([a.fake]);
		expect(() => usage.read()).not.toThrow();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(log).toHaveBeenCalledWith(expect.stringContaining('a'), 'warn');
	});
});
