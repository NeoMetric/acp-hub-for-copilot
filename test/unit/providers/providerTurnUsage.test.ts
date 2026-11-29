import { describe, expect, it, vi } from 'vitest';
import { UsageStore } from '../../../src/engine/chat/usage';
import type { ControlSurface } from '../../../src/engine/control/ControlService';
import { ProviderControl } from '../../../src/engine/providers/control';
import { ControlPage } from '../../../src/ui/controlPage';
import type { ControlState } from '../../../src/ui/messages';
import { renderProviders } from '../../../src/ui/render';

const TURN = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 300, cachedWriteTokens: 0, totalTokens: 410 };

/** A provider of a type with no meters, over the usage store the agent cards read too. */
function setup() {
	const store = new UsageStore(() => undefined);
	const adapter = { type: 'plain', displayName: 'Plain', defaultBaseUrl: 'https://plain.test/v1' };
	const provider = { id: 'plain-one', record: { id: 'plain-one', type: 'plain', label: 'one' }, prefix: 'plain-one', aliases: [], adapter, displayName: 'Plain · one', baseUrl: adapter.defaultBaseUrl, headers: {} };
	const directory = { find: () => provider, list: () => [provider], isEnabled: () => true, keyOf: async () => 'sk-x', adapterList: () => [adapter] };
	const providers = new ProviderControl({ directory, catalog: { savedOf: () => [] }, usage: store, log: () => undefined } as never);

	// A surface that, like the real one, throws for an id that is not an agent.
	const changes: Array<(id: string) => void> = [];
	const surface = {
		agents: () => [],
		visibleAgents: () => [],
		saveVisibleAgents: async () => { },
		readGlobalSetting: () => undefined,
		usage: (id: string) => { throw new Error(`Unknown agent: ${id}`); },
		onUsageChange: (listener: (id: string) => void) => { changes.push(listener); return { dispose() { } }; },
	} as unknown as ControlSurface;
	store.onDidChange(id => changes.forEach(listener => listener(id)));
	const page = new ControlPage(surface, { openExternal: async () => { }, copyToClipboard: async () => { } }, undefined, undefined, undefined, providers);
	return { store, page };
}

describe('provider cards and the usage of their turns', () => {
	it('shows the cache hit rate of a recorded turn, though the type has no meters', async () => {
		const { store, page } = setup();
		store.recordTurn('plain-one', TURN, false);
		const card = (await page.state()).providers![0];
		expect(card.usage.status).toBe('unsupported');
		expect(card.usage.windows.map(window => window.label)).toEqual(['Cumulative cache hit rate', 'Last chat turn cache hit rate']);
		const html = renderProviders([card], [], {});
		expect(html).toContain('Cumulative cache hit rate');
		expect(html).not.toContain('refreshProviderUsage');
	});

	it('draws the card again after a turn, without failing the store', async () => {
		const { store, page } = setup();
		const seen: ControlState[] = [];
		page.onState(state => { seen.push(state); });
		expect(() => store.recordTurn('plain-one', TURN, false)).not.toThrow();
		await vi.waitFor(() => expect(seen.at(-1)?.providers?.[0].usage.windows).toHaveLength(2));
	});
});
