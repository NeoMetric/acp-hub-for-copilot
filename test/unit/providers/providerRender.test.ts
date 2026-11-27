import { describe, expect, it } from 'vitest';
import type { ControlAction, ControlState, ProviderCardState, ProviderTypeView } from '../../../src/ui/messages';
import { mountPage } from '../../../src/ui/page';
import { renderProviders } from '../../../src/ui/render';
import type { ControlTransport } from '../../../src/ui/transport';

const TYPES: ProviderTypeView[] = [
	{ type: 'type-one', displayName: 'Type One', defaultBaseUrl: 'https://one.test/v1', keyPrefix: 'sk-' },
	{ type: 'type-two', displayName: 'Type Two', defaultBaseUrl: 'https://two.test/v1' },
];

function provider(overrides: Partial<ProviderCardState> = {}): ProviderCardState {
	return {
		id: 'one-work', type: 'type-one', typeName: 'Type One', label: 'work', displayName: 'Type One · work', vendor: 'Type One · work',
		enabled: true, baseUrl: 'https://one.test/v1', defaultBaseUrl: 'https://one.test/v1', headers: { 'X-Team': 'a' },
		hasKey: true, keyStatus: 'ok', modelCount: 3, usage: { status: 'unsupported', windows: [] },
		...overrides,
	};
}

describe('renderProviders', () => {
	it('draws a Providers section with an add row and one card per provider', () => {
		const html = renderProviders([provider(), provider({ id: 'one-home', label: 'home', displayName: 'Type One · home' })], TYPES, {});
		expect(html).toContain('Providers');
		expect(html).toContain('data-action="addProvider"');
		expect(html).toMatch(/<select[^>]*data-provider-add="type"/);
		expect(html).toContain('Type One</option>');
		expect(html).toContain('Type Two</option>');
		expect(html.match(/<section class="panel" data-provider-card/g)).toHaveLength(2);
		for (const needle of ['data-action="setProviderEnabled"', 'data-provider-field="baseUrl"', 'data-provider-field="headerName"', 'data-action="addHeaderRow"',
			'data-action="showProviderKey"', 'data-action="refreshProviderModels"', 'data-action="removeProvider"']) {
			expect(html).toContain(needle);
		}
		expect(html).toContain('<span>Models</span><span class="num">3</span>');
	});

	it('asks before removing, and offers the default base URL only when it was changed', () => {
		const html = renderProviders([provider({ baseUrl: 'https://custom.test/v1' })], TYPES, { confirmRemove: new Set(['one-work']) });
		expect(html).toContain('data-action="confirmRemoveProvider"');
		expect(html).toContain('data-action="cancelRemoveProvider"');
		expect(html).not.toContain('data-action="removeProvider"');
		expect(html).toContain('data-action="resetProviderBaseUrl"');
		expect(renderProviders([provider()], TYPES, {})).not.toContain('resetProviderBaseUrl');
	});

	it('shows the add notice and the card error', () => {
		const html = renderProviders([provider({ error: 'Old key kept.' })], TYPES, { notice: 'Key rejected.' });
		expect(html).toContain('Key rejected.');
		expect(html).toContain('Old key kept.');
	});

	it('draws meter bars only for a provider whose usage has windows', () => {
		const plain = renderProviders([provider()], TYPES, {});
		expect(plain).not.toContain('class="bar"');
		expect(plain).not.toContain('refreshProviderUsage');
		const metered = renderProviders([provider({ usage: { status: 'ok', windows: [{ label: 'Month', usedPercent: 40 }] } })], TYPES, {});
		expect(metered).toContain('class="bar"');
		expect(metered).toContain('data-action="refreshProviderUsage"');
	});

	it('names no provider type in the markup it draws from an empty list of types', () => {
		expect(renderProviders([], [], {})).not.toMatch(/<option/);
	});
});

/** A root without a DOM, as the other page tests use. */
class FakeRoot {
	innerHTML = '';
	private readonly listeners = new Map<string, (event: unknown) => void>();
	addEventListener(type: string, listener: (event: unknown) => void): void {
		this.listeners.set(type, listener);
	}
	fire(type: string, target: unknown): void {
		this.listeners.get(type)?.({ target });
	}
}

describe('the Providers section in the page', () => {
	function mount(state: ControlState) {
		const sent: ControlAction[] = [];
		let deliver: (state: ControlState) => void = () => undefined;
		const transport = {
			send: (action: ControlAction) => { sent.push(action); },
			onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; },
		} as ControlTransport;
		const root = new FakeRoot();
		mountPage(transport, root as unknown as HTMLElement);
		deliver(state);
		const click = (action: string, dataset: Record<string, string> = {}) =>
			root.fire('click', { closest: () => ({ disabled: false, dataset: { action, ...dataset } }) });
		const input = (dataset: Record<string, string>, value: string) => root.fire('input', { dataset, value });
		return { root, sent, click, input };
	}
	const STATE: ControlState = { agents: [], providers: [provider()], providerTypes: TYPES };

	it('sends the typed provider and forgets the key at once', () => {
		const { root, sent, click, input } = mount(STATE);
		expect(root.innerHTML).toContain('data-action="addProvider"');
		input({ providerAdd: 'label' }, 'home');
		input({ providerAdd: 'key' }, 'sk-abc');
		click('addProvider');
		expect(sent).toContainEqual({ type: 'addProvider', providerType: 'type-one', label: 'home', key: 'sk-abc' });
		sent.length = 0;
		click('addProvider');
		expect(sent).toEqual([]);
	});

	it('sends the replacement key, then closes the field', () => {
		const { root, sent, click, input } = mount(STATE);
		click('showProviderKey', { provider: 'one-work' });
		input({ providerField: 'key', provider: 'one-work' }, 'sk-new');
		click('replaceProviderKey', { provider: 'one-work' });
		expect(sent).toContainEqual({ type: 'replaceProviderKey', providerId: 'one-work', key: 'sk-new' });
		expect(root.innerHTML).not.toContain('data-provider-field="key"');
	});

	it('removes a provider only after the confirmation', () => {
		const { sent, click } = mount(STATE);
		click('removeProvider', { provider: 'one-work' });
		expect(sent.some(action => action.type === 'removeProvider')).toBe(false);
		click('confirmRemoveProvider', { provider: 'one-work' });
		expect(sent).toContainEqual({ type: 'removeProvider', providerId: 'one-work' });
	});

	it('sends the whole header map, leaving out rows with no name', () => {
		const { sent, click, input } = mount(STATE);
		click('addHeaderRow', { provider: 'one-work' });
		input({ providerField: 'headerName', provider: 'one-work', index: '1' }, 'X-Other');
		input({ providerField: 'headerValue', provider: 'one-work', index: '1' }, 'b');
		click('addHeaderRow', { provider: 'one-work' });
		click('saveProviderHeaders', { provider: 'one-work' });
		expect(sent).toContainEqual({ type: 'setProviderHeaders', providerId: 'one-work', headers: { 'X-Team': 'a', 'X-Other': 'b' } });
	});
});
