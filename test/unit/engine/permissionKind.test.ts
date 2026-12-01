/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { permissionDetailOf } from '../../../src/engine/agentRuns/permissionKind';

describe('permissionDetailOf', () => {
	it('gives the path of each diff when no locations are given', () => {
		const content = [{ type: 'diff', path: '/w/a.txt', oldText: 'a', newText: 'b' }, { type: 'content', content: { type: 'text', text: 'x' } }, { type: 'diff', path: '/w/b.txt', newText: 'c' }];

		expect(permissionDetailOf({ content })).toBe('/w/a.txt, /w/b.txt');
	});

	it('prefers the locations over the diffs', () => {
		expect(permissionDetailOf({ locations: [{ path: '/w/l.txt' }], content: [{ type: 'diff', path: '/w/a.txt', newText: 'b' }] })).toBe('/w/l.txt');
	});
});
