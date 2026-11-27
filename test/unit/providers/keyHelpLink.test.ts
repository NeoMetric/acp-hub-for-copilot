import { describe, expect, it } from 'vitest';
import type { ProviderTypeView } from '../../../src/ui/messages';
import { renderProviders } from '../../../src/ui/render';

const TYPES: ProviderTypeView[] = [
	{ type: 'type-one', displayName: 'Type One', defaultBaseUrl: 'https://one.test/v1', keyHelpUrl: 'https://one.test/keys?a=1&b=2' },
	{ type: 'type-two', displayName: 'Type Two', defaultBaseUrl: 'https://two.test/v1' },
];

describe('the key help link of the add row', () => {
	it('links to the page where a key is made for the selected type', () => {
		const html = renderProviders([], TYPES, { adding: new Set(['type-one']) });
		expect(html).toContain('href="https://one.test/keys?a=1&amp;b=2"');
		expect(html).toContain('Get a key');
		expect(html).toContain('rel="noopener"');
	});

	it('shows no link for a type without one', () => {
		const html = renderProviders([], TYPES, { adding: new Set(['type-two']) });
		expect(html).not.toContain('Get a key');
	});

	it('shows no link for an address that is not http or https', () => {
		const html = renderProviders([], [{ ...TYPES[0], keyHelpUrl: 'javascript:alert(1)' }], { adding: new Set(['type-one']) });
		expect(html).not.toContain('Get a key');
	});
});
