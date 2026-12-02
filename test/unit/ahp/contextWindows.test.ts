/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { ContextWindows } from '../../../src/hosts/ahp/contextWindows';

describe('the context windows the agents report', () => {
	it('says whether a reported size is new', () => {
		const windows = new ContextWindows();

		expect(windows.learn('m', 100)).toBe(true);
		expect(windows.learn('m', 100)).toBe(false);
		expect(windows.learn('m', 200)).toBe(true);
		expect(windows.of('m')).toBe(200);
		expect(windows.of('x')).toBeUndefined();
	});
});
