import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../../../src/core/adapter';
import type { ControlSurface } from '../../../src/engine/control/ControlService';
import type { ProviderControl } from '../../../src/engine/providers/control';
import { ControlPage } from '../../../src/ui/controlPage';
import type { ControlAction } from '../../../src/ui/messages';

const KEY = 'sk-secret-value-123';

function surface(): ControlSurface {
	return {
		agents: () => [] as AgentAdapter[],
		visibleAgents: () => [],
		saveVisibleAgents: async () => { },
		onUsageChange: () => ({ dispose() { } }),
		readGlobalSetting: () => undefined,
	} as unknown as ControlSurface;
}

function fakeProviders(overrides: Partial<Record<string, unknown>> = {}) {
	const listeners: Array<(id: string) => void> = [];
	const outcome = { ok: true };
	const calls = {
		add: vi.fn(async () => outcome),
		remove: vi.fn(async () => { }),
		setEnabled: vi.fn(async () => { }),
		replaceKey: vi.fn(async () => outcome),
		setBaseUrl: vi.fn(async () => outcome),
		setHeaders: vi.fn(async () => outcome),
		refreshModels: vi.fn(async () => outcome),
		refreshMeters: vi.fn(async () => { }),
		rename: vi.fn(async () => outcome),
		removeAlias: vi.fn(async () => outcome),
	};
	const control = {
		types: () => [{ type: 'opencode-go', idPrefix: 'opencode', displayName: 'OpenCode Go', defaultBaseUrl: 'https://example.test/v1', keyPrefix: 'sk-' }],
		list: () => [{
			id: 'opencode-work',
			record: { id: 'opencode-work', type: 'opencode-go', label: 'work' },
			prefix: 'opencode-work',
			aliases: ['opencode-old'],
			adapter: { type: 'opencode-go', displayName: 'OpenCode Go', defaultBaseUrl: 'https://example.test/v1' },
			displayName: 'OpenCode Go · work',
			baseUrl: 'https://example.test/v1',
			headers: { 'X-Team': 'a' },
		}],
		isEnabled: () => true,
		hasKey: async () => true,
		keyStatus: () => 'ok',
		modelCount: () => 2,
		meters: () => ({ status: 'ok', extraWindows: [], reading: { windows: [{ label: 'Month', usedPercent: 40 }] } }),
		onChange: (listener: (id: string) => void) => { listeners.push(listener); return () => { }; },
		addProgress: () => undefined,
		dismissAdd: vi.fn(),
		...calls,
		...overrides,
	} as unknown as ProviderControl;
	return { control, calls, listeners };
}

function pageOf(providers?: ProviderControl) {
	const host = { openExternal: vi.fn(async () => { }), copyToClipboard: vi.fn(async () => { }) };
	return new ControlPage(surface(), host, undefined, undefined, undefined, providers);
}

describe('ControlPage providers', () => {
	it('adds providers and provider types to the state only when given a provider control', async () => {
		expect((await pageOf().state()).providers).toBeUndefined();
		expect((await pageOf().state()).providerTypes).toBeUndefined();

		const state = await pageOf(fakeProviders().control).state();
		expect(state.providerTypes).toEqual([{ type: 'opencode-go', idPrefix: 'opencode', displayName: 'OpenCode Go', defaultBaseUrl: 'https://example.test/v1', keyPrefix: 'sk-' }]);
		expect(state.providers?.[0]).toMatchObject({
			id: 'opencode-work', type: 'opencode-go', typeName: 'OpenCode Go', label: 'work', prefix: 'opencode-work', aliases: ['opencode-old'],
			displayName: 'OpenCode Go · work', vendor: 'OpenCode Go · work', hasKey: true, keyStatus: 'ok',
			modelCount: 2, enabled: true, baseUrl: 'https://example.test/v1', defaultBaseUrl: 'https://example.test/v1',
			headers: { 'X-Team': 'a' },
			usage: { status: 'ok', windows: [{ label: 'Month', usedPercent: 40 }] },
		});
	});

	it('routes each provider action to the provider control', async () => {
		const { control, calls } = fakeProviders();
		const page = pageOf(control);
		const table: Array<[ControlAction, keyof typeof calls, unknown[]]> = [
			[{ type: 'addProvider', providerType: 'opencode-go', label: 'home', key: KEY }, 'add', ['opencode-go', 'home', KEY]],
			[{ type: 'removeProvider', providerId: 'opencode-work' }, 'remove', ['opencode-work']],
			[{ type: 'setProviderEnabled', providerId: 'opencode-work', enabled: false }, 'setEnabled', ['opencode-work', false]],
			[{ type: 'replaceProviderKey', providerId: 'opencode-work', key: KEY }, 'replaceKey', ['opencode-work', KEY]],
			[{ type: 'setProviderBaseUrl', providerId: 'opencode-work', baseUrl: '' }, 'setBaseUrl', ['opencode-work', '']],
			[{ type: 'setProviderHeaders', providerId: 'opencode-work', headers: { A: 'b' } }, 'setHeaders', ['opencode-work', { A: 'b' }]],
			[{ type: 'refreshProviderModels', providerId: 'opencode-work' }, 'refreshModels', ['opencode-work']],
			[{ type: 'refreshProviderUsage', providerId: 'opencode-work' }, 'refreshMeters', ['opencode-work', true]],
			[{ type: 'renameProvider', providerId: 'opencode-work', label: 'home' }, 'rename', ['opencode-work', 'home']],
			[{ type: 'removeProviderAlias', providerId: 'opencode-work', alias: 'opencode-old' }, 'removeAlias', ['opencode-work', 'opencode-old']],
		];
		for (const [action, method, args] of table) {
			await page.handle(action);
			expect(calls[method]).toHaveBeenCalledWith(...args);
		}
	});

	it('shows a refused add on the add row, not as a card', async () => {
		const { control } = fakeProviders({ add: async () => ({ ok: false, message: 'The provider rejected the key.' }) });
		const page = pageOf(control);
		await page.handle({ type: 'addProvider', providerType: 'opencode-go', label: 'home', key: KEY });
		const state = await page.state();
		expect(state.providerNotice).toBe('The provider rejected the key.');
		expect(state.providers?.map(card => card.id)).toEqual(['opencode-work']);
	});

	it('shows a failed add in the add panel of its type, not as the notice, until it is dismissed', async () => {
		let progress: { name: string; step: string; message?: string } | undefined;
		const dismissAdd = vi.fn(() => { progress = undefined; });
		const { control } = fakeProviders({
			add: async () => { progress = { name: 'home', step: 'failed', message: 'The usage could not be read: down' }; return { ok: false, message: progress.message }; },
			addProgress: () => progress,
			dismissAdd,
		});
		const page = pageOf(control);
		await page.handle({ type: 'addProvider', providerType: 'opencode-go', label: 'home', key: KEY });
		const state = await page.state();
		expect(state.providerNotice).toBeUndefined();
		expect(state.providerTypes?.[0].adding).toEqual({ name: 'home', step: 'failed', message: 'The usage could not be read: down' });

		await page.handle({ type: 'dismissProviderAdd', providerType: 'opencode-go' });
		expect(dismissAdd).toHaveBeenCalledWith('opencode-go');
		expect((await page.state()).providerTypes?.[0].adding).toBeUndefined();
	});

	it('shows a refused key replacement on the card', async () => {
		const { control } = fakeProviders({ replaceKey: async () => ({ ok: false, message: 'The old key is kept.' }) });
		const page = pageOf(control);
		await page.handle({ type: 'replaceProviderKey', providerId: 'opencode-work', key: KEY });
		expect((await page.state()).providers?.[0].error).toBe('The old key is kept.');
	});

	it('shows a refused rename on that provider\'s card, and clears it on the next success', async () => {
		let refuse = true;
		const { control } = fakeProviders({ rename: async () => refuse ? { ok: false, message: 'OpenCode Go already has an account named home.' } : { ok: true } });
		const page = pageOf(control);
		await page.handle({ type: 'renameProvider', providerId: 'opencode-work', label: 'home' });
		expect((await page.state()).providers?.[0].error).toBe('OpenCode Go already has an account named home.');
		refuse = false;
		await page.handle({ type: 'renameProvider', providerId: 'opencode-work', label: 'other' });
		expect((await page.state()).providers?.[0].error).toBeUndefined();
	});

	it('shows a rejected alias removal on the card', async () => {
		const { control } = fakeProviders({ removeAlias: async () => { throw new Error('Gone.'); } });
		const page = pageOf(control);
		await page.handle({ type: 'removeProviderAlias', providerId: 'opencode-work', alias: 'opencode-old' });
		expect((await page.state()).providers?.[0].error).toBe('Gone.');
	});

	it('never puts a key in the state', async () => {
		const { control } = fakeProviders();
		const page = pageOf(control);
		await page.handle({ type: 'addProvider', providerType: 'opencode-go', label: 'home', key: KEY });
		await page.handle({ type: 'replaceProviderKey', providerId: 'opencode-work', key: KEY });
		expect(JSON.stringify(await page.state())).not.toContain(KEY);
	});

	it('ignores a provider action whose fields are not strings', async () => {
		const { control, calls } = fakeProviders();
		await pageOf(control).handle({ type: 'removeProvider', providerId: 7 } as unknown as ControlAction);
		expect(calls.remove).not.toHaveBeenCalled();
	});

	it('publishes again when the provider control reports a change', async () => {
		const { control, listeners } = fakeProviders();
		const page = pageOf(control);
		const seen = vi.fn();
		page.onState(seen);
		listeners[0]('opencode-work');
		await vi.waitFor(() => expect(seen).toHaveBeenCalled());
	});
});
