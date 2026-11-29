/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { accountFolder, accountsRoot, agentsRoot, usageRoot } from '../../src/engine/store/paths';

describe('the store folders', () => {
	it('keeps each account in a folder of its own under accounts', () => {
		expect(accountsRoot('/store')).toBe(path.join(path.resolve('/store'), 'accounts'));
		expect(accountFolder('/store', 'claude-k1')).toBe(path.join(path.resolve('/store'), 'accounts', 'claude-k1'));
		expect(accountsRoot('/store')).not.toBe(agentsRoot('/store'));
	});

	it('keeps the usage tallies in a folder of their own under the store root', () => {
		expect(usageRoot('/store')).toBe(path.join(path.resolve('/store'), 'usage'));
		expect(usageRoot('/store')).not.toBe(agentsRoot('/store'));
	});
});
