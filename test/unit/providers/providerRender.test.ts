import { describe, expect, it } from 'vitest';
import type { ControlAction, ControlState, ProviderCardState, ProviderTypeView } from '../../../src/ui/messages';
import { mountPage } from '../../../src/ui/page';
import { renderProviders } from '../../../src/ui/render';
import type { ControlTransport } from '../../../src/ui/transport';

const TYPES: ProviderTypeView[] = [
	{ type: 'type-one', idPrefix: 'one', displayName: 'Type One', defaultBaseUrl: 'https://one.test/v1', keyPrefix: 'sk-' },
	{ type: 'type-two', idPrefix: 'two', displayName: 'Type Two', defaultBaseUrl: 'https://two.test/v1' },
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
	it('groups existing labelled accounts without inventing a Default account', () => {
		const html = renderProviders([provider(), provider({ id: 'one-home', label: 'home' })], TYPES, {});
		expect(html.match(/<section class="panel" data-provider-card/g)).toHaveLength(1);
		expect(html).toContain('<h1>API Key providers</h1>');
		expect(html).toContain('data-provider-account="one-work"');
		expect(html).toContain('data-provider-account="one-home"');
		expect(html).not.toContain('>Default<');
		expect(html).not.toContain('data-provider-field="baseUrl"');
		expect(html).not.toContain('data-provider-add="label"');
		expect(html).toContain('data-action="selectProviderType" data-provider-type="type-two"');
		expect(html).not.toContain('data-action="selectProviderType" data-provider-type="type-one"');
	});
	it('keeps connection editing behind Settings and offers Add account in the footer', () => {
		const closed = renderProviders([provider()], TYPES, {});
		expect(closed).toMatch(/<button class="btn" data-action="openProviderAdd" data-provider-type="type-one"[^>]*>[^]*Add account<\/button>/);
		expect(closed).not.toContain('data-provider-add="label"');

		const html = renderProviders([provider(), provider({ id: 'one-home', label: 'home', displayName: 'Type One · home' })], TYPES, { openSettings: new Set(['type-one']), addOpen: new Set(['type-one']), addDrafts: new Map([['type-one', 'Personal']]) });
		expect(html).toContain('data-action="addProvider"');
		expect(html).toContain('data-provider-add="label" data-provider-type="type-one"');
		// No account holds the bare prefix yet, so the next one gets it.
		expect(html).toContain('>one/&lt;model&gt;');
		expect(html).not.toContain('data-action="openProviderAdd"');
		expect(html.match(/<section class="panel" data-provider-card/g)).toHaveLength(1);
		for (const needle of ['data-action="setProviderEnabled"', 'data-provider-field="baseUrl"', 'data-provider-field="headerName"', 'data-action="addHeaderRow"',
			'data-action="showProviderKey"', 'data-action="refreshProviderTypeModels"', 'data-action="removeProvider"']) {
			expect(html).toContain(needle);
		}
		expect(html).toContain('Key accepted · 3 models');
		const named = renderProviders([provider({ id: 'one', label: 'Personal' })], TYPES, { addOpen: new Set(['type-one']), addDrafts: new Map([['type-one', 'Work']]) });
		expect(named).toContain('one-work/&lt;model&gt;');
	});

	it('asks before removing, and offers the default base URL only when it was changed', () => {
		const html = renderProviders([provider({ baseUrl: 'https://custom.test/v1' })], TYPES, { confirmRemove: new Set(['one-work']), openSettings: new Set(['type-one']) });
		expect(html).toContain('data-action="confirmRemoveProvider"');
		expect(html).toContain('data-action="cancelRemoveProvider"');
		expect(html).toContain('data-action="resetProviderBaseUrl"');
		expect(renderProviders([provider()], TYPES, {})).not.toContain('resetProviderBaseUrl');
	});

	it('asks a first account for a name and a key, like any other, and warns before overwriting differing legacy settings', () => {
		const html = renderProviders([], TYPES, { adding: new Set(['type-one']) });
		expect(html).toContain('data-provider-add="label" data-provider-type="type-one"');
		expect(html).toContain('data-provider-add="key" data-provider-type="type-one"');
		expect(html).toContain('one/&lt;model&gt;');
		const legacy = renderProviders([provider(), provider({ id: 'one-home', label: 'home', baseUrl: 'https://home.test/v1' })], TYPES, { openSettings: new Set(['type-one']) });
		expect(legacy).toContain('Accounts currently use different connection settings.');
	});

	it('says a type with no account needs one, and shows the two checks of an add, then why it failed', () => {
		const empty = renderProviders([], [{ ...TYPES[0], adding: undefined }], { adding: new Set(['type-one']) });
		expect(empty).toContain('Add account');
		const checking = renderProviders([provider()], [{ ...TYPES[0], adding: { name: 'Home', step: 'usage' } }], {});
		expect(checking).toContain('Adding Home');
		expect(checking).toMatch(/class="done"[^]*Key accepted[^]*Reading usage/);
		expect(checking).not.toContain('data-provider-add="key"');
		const failed = renderProviders([provider()], [{ ...TYPES[0], adding: { name: 'Home', step: 'failed', message: 'The provider rejected the key: 401' } }], {});
		expect(failed).toContain('The provider rejected the key: 401 No account was added.');
		expect(failed).toMatch(/data-provider-add="label"[^>]*value="Home"/);
		expect(failed).toMatch(/data-action="addProvider"[^>]*>Try again/);
	});

	it('prefills Default for the first account of a type and previews its example ids', () => {
		const html = renderProviders([], [{ ...TYPES[1], exampleModels: ['vendor/model-a'] }], { adding: new Set(['type-two']) });
		expect(html).toMatch(/data-provider-add="label"[^>]*value="Default"/);
		expect(html).toContain('<code>two/vendor/model-a</code>');
		expect(html).toContain('keeps the short');
	});

	it('flags a provider account name that is already used and disables Add account', () => {
		const html = renderProviders([provider()], TYPES, { addOpen: new Set(['type-one']), addDrafts: new Map([['type-one', 'WORK']]) });
		expect(html).toMatch(/data-provider-add="label"[^>]*aria-invalid="true"/);
		expect(html).toContain('“work” is already used by another Type One account.');
		expect(html).toMatch(/data-action="addProvider" data-provider-type="type-one" disabled/);
	});

	it('labels the card switch Provider and lists the accounts, each with its own switch first', () => {
		const html = renderProviders([provider(), provider({ id: 'one-home', label: 'home', enabled: false })], TYPES, {});
		expect(html).toMatch(/<label class="scope"[^>]*>[^]*Provider<input class="switch" type="checkbox" data-action="setProviderTypeEnabled"/);
		expect(html).toContain('<div class="alist">');
		expect(html).toMatch(/<div class="acct-line"><input class="switch sm" type="checkbox" aria-label="Use home" data-action="setProviderEnabled" data-provider="one-home"/);
		expect(html).toMatch(/data-provider-account="one-home"[^]*<span class="st">Off<\/span>/);
		expect(html).not.toContain('>Enabled<');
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
		return { root, sent, click, input, deliver };
	}
	const STATE: ControlState = { agents: [], providers: [provider()], providerTypes: TYPES };

	it('sends the typed provider and forgets the key at once', () => {
		const { root, sent, click, input } = mount(STATE);
		click('openProviderAdd', { providerType: 'type-one' });
		expect(root.innerHTML).toContain('data-action="addProvider"');
		input({ providerAdd: 'label', providerType: 'type-one' }, 'home');
		input({ providerAdd: 'key', providerType: 'type-one' }, 'sk-abc');
		click('addProvider', { providerType: 'type-one' });
		expect(sent).toContainEqual({ type: 'addProvider', providerType: 'type-one', label: 'home', key: 'sk-abc' });
		sent.length = 0;
		click('addProvider', { providerType: 'type-one' });
		expect(sent).toEqual([]);
	});

	it('selects an unconfigured type and adds its first account by name and key', () => {
		const { root, sent, click, input, deliver } = mount(STATE);
		click('selectProviderType', { providerType: 'type-two' });
		expect(root.innerHTML).toContain('data-provider-card="type-two"');
		click('addProvider', { providerType: 'type-two' });
		expect(sent.some(action => action.type === 'addProvider')).toBe(false);
		expect(root.innerHTML).toContain('Enter an account name and a key.');
		input({ providerAdd: 'label', providerType: 'type-two' }, 'Personal');
		input({ providerAdd: 'key', providerType: 'type-two' }, 'first-key');
		click('addProvider', { providerType: 'type-two' });
		expect(sent).toContainEqual({ type: 'addProvider', providerType: 'type-two', label: 'Personal', key: 'first-key' });
		deliver({ ...STATE, providers: [...STATE.providers!, provider({ id: 'two', type: 'type-two', typeName: 'Type Two', label: 'Personal', displayName: 'Type Two · Personal' })] });
		expect(root.innerHTML).not.toContain('data-provider-add="key" data-provider-type="type-two"');
		expect(root.innerHTML).toContain('data-provider-account="two"');
	});

	it('keeps refused labels retryable and never accepts a matching label from another type as success', () => {
		const { root, sent, click, input, deliver } = mount(STATE);
		click('openProviderAdd', { providerType: 'type-one' });
		input({ providerAdd: 'label', providerType: 'type-one' }, 'home');
		input({ providerAdd: 'key', providerType: 'type-one' }, 'sk-bad');
		click('addProvider', { providerType: 'type-one' });
		deliver({ ...STATE, providers: [...STATE.providers!, provider({ id: 'two-home', type: 'type-two', label: 'home' })], providerNotice: 'Key rejected.' });
		expect(root.innerHTML).toContain('value="home"');
		expect(root.innerHTML).toContain('Key rejected.');
		input({ providerAdd: 'key', providerType: 'type-one' }, 'sk-good');
		click('addProvider', { providerType: 'type-one' });
		expect(sent.filter(action => action.type === 'addProvider')).toHaveLength(2);
	});

	it('keeps a duplicate account label after refusal instead of treating the existing account as the new one', () => {
		const { root, click, input, deliver } = mount(STATE);
		click('openProviderAdd', { providerType: 'type-one' });
		input({ providerAdd: 'label', providerType: 'type-one' }, 'work');
		input({ providerAdd: 'key', providerType: 'type-one' }, 'sk-unused');
		click('addProvider', { providerType: 'type-one' });
		deliver({ ...STATE, providerNotice: 'An account with this name already exists.' });
		expect(root.innerHTML).toContain('value="work"');
		expect(root.innerHTML).toContain('An account with this name already exists.');
	});

	it('sends Default for the first account of a type when the name was left as prefilled', () => {
		const { sent, click, input } = mount(STATE);
		click('selectProviderType', { providerType: 'type-two' });
		input({ providerAdd: 'key', providerType: 'type-two' }, 'first-key');
		click('addProvider', { providerType: 'type-two' });
		expect(sent).toContainEqual({ type: 'addProvider', providerType: 'type-two', label: 'Default', key: 'first-key' });
	});

	it('does not send a provider account name that is already used', () => {
		const { sent, click, input } = mount(STATE);
		click('openProviderAdd', { providerType: 'type-one' });
		input({ providerAdd: 'label', providerType: 'type-one' }, 'Work');
		input({ providerAdd: 'key', providerType: 'type-one' }, 'sk-abc');
		click('addProvider', { providerType: 'type-one' });
		expect(sent.some(action => action.type === 'addProvider')).toBe(false);
	});

	it('applies shared URL and headers and model refresh only to accounts of the chosen type', () => {
		const { sent, click, input } = mount({ ...STATE, providers: [provider(), provider({ id: 'one-home' }), provider({ id: 'two', type: 'type-two' })] });
		input({ providerField: 'baseUrl', provider: 'one-work' }, 'https://shared.test/v1');
		click('saveProviderBaseUrl', { provider: 'one-work' });
		click('saveProviderHeaders', { provider: 'one-work' });
		click('refreshProviderTypeModels', { providerType: 'type-one' });
		expect(sent.filter(action => action.type !== 'ready')).toEqual([
			{ type: 'setProviderBaseUrl', providerId: 'one-work', baseUrl: 'https://shared.test/v1' },
			{ type: 'setProviderBaseUrl', providerId: 'one-home', baseUrl: 'https://shared.test/v1' },
			{ type: 'setProviderHeaders', providerId: 'one-work', headers: { 'X-Team': 'a' } },
			{ type: 'setProviderHeaders', providerId: 'one-home', headers: { 'X-Team': 'a' } },
			{ type: 'refreshProviderModels', providerId: 'one-work' },
			{ type: 'refreshProviderModels', providerId: 'one-home' },
		]);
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
