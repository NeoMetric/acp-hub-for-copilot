/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { ToolCatalogueSpec } from '../../../src/core/vendors';
import { catalogueOf, deepMerge, groupState, offFragment } from '../../../src/engine/agentRuns/toolCatalogue';

describe('offFragment', () => {
	it('joins disallowed tools of two groups', () => {
		const catalogue: ToolCatalogueSpec = {
			groups: [
				{ id: 'web', label: 'Web', names: ['WebFetch', 'WebSearch'], off: { disallowedTools: ['WebFetch', 'WebSearch'] } },
				{ id: 'nb', label: 'Notebooks', names: ['NotebookEdit'], off: { disallowedTools: ['NotebookEdit'] } },
			],
		};
		expect(offFragment(catalogue, ['web', 'nb'], [])).toEqual({ disallowedTools: ['WebFetch', 'WebSearch', 'NotebookEdit'] });
	});

	it('nests feature switches', () => {
		const catalogue: ToolCatalogueSpec = {
			groups: [
				{ id: 'img', label: 'Image viewer', names: ['view_image'], off: { features: { view_image: false } } },
				{ id: 'sleep', label: 'Sleep', names: ['sleep'], off: { features: { sleep_tool: false } } },
			],
		};
		expect(offFragment(catalogue, ['img', 'sleep'], [])).toEqual({ features: { view_image: false, sleep_tool: false } });
	});

	it('fills the app id', () => {
		const catalogue: ToolCatalogueSpec = {
			groups: [],
			apps: { label: 'Apps', off: { apps: { '{id}': { enabled: false } } } },
		};
		expect(offFragment(catalogue, [], ['connector_a', 'connector_b'])).toEqual({
			apps: { connector_a: { enabled: false }, connector_b: { enabled: false } },
		});
	});

	it('fills the app id in string and array values too', () => {
		const catalogue: ToolCatalogueSpec = {
			groups: [],
			apps: { label: 'Apps', off: { x: { '{id}': { enabled: false } }, list: ['{id}'], note: 'app {id}' } },
		};
		expect(offFragment(catalogue, [], ['a'])).toEqual({ x: { a: { enabled: false } }, list: ['a'], note: 'app a' });
	});

	it('skips required, read-only and unknown groups', () => {
		const catalogue: ToolCatalogueSpec = {
			groups: [
				{ id: 'shell', label: 'Shell', names: ['Bash'], required: true, off: { disallowedTools: ['Bash'] } },
				{ id: 'ro', label: 'Read-only', names: ['x'] },
				{ id: 'web', label: 'Web', names: ['WebFetch'], off: { disallowedTools: ['WebFetch'] } },
			],
		};
		expect(offFragment(catalogue, ['shell', 'ro', 'nope'], [])).toEqual({});
		expect(offFragment(catalogue, ['shell', 'web'], ['a'])).toEqual({ disallowedTools: ['WebFetch'] });
	});

	it('joins arrays without duplicates and lets a later scalar win', () => {
		expect(deepMerge({ list: ['a', 'b'], n: 1 }, { list: ['b', 'c'], n: 2 })).toEqual({ list: ['a', 'b', 'c'], n: 2 });
	});
});

describe('groupState', () => {
	it('lets required win and treats a group without off as read-only', () => {
		expect(groupState({ id: 'a', label: 'A', names: ['x'], required: true, off: { k: 1 } })).toBe('required');
		expect(groupState({ id: 'a', label: 'A', names: ['x'], off: { k: 1 } })).toBe('switchable');
		expect(groupState({ id: 'a', label: 'A', names: ['x'] })).toBe('readOnly');
	});
});

describe('deepMerge', () => {
	it('merges nested objects and keeps the rest', () => {
		expect(deepMerge({ features: { a: true }, x: 1 }, { features: { b: false } })).toEqual({ features: { a: true, b: false }, x: 1 });
	});
});

describe('the registry catalogues', () => {
	it.each(['claude', 'codex', 'google'])('the %s entry is well formed', id => {
		const catalogue = catalogueOf(id);
		expect(catalogue).toBeDefined();
		const ids = catalogue!.groups.map(group => group.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const group of catalogue!.groups) {
			expect(group.id).not.toBe('');
			expect(group.label).not.toBe('');
			expect(group.names.length).toBeGreaterThan(0);
			expect(Boolean(group.required && group.off)).toBe(false);
		}
	});

	it('reads an account of an agent through its type', () => {
		expect(catalogueOf('claude-work')).toBe(catalogueOf('claude'));
		expect(catalogueOf('unknown')).toBeUndefined();
	});
});
