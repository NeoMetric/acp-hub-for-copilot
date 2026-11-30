/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../../../src/adapters/claude';
import { codexAdapter } from '../../../../src/adapters/codex';
import { googleAdapter } from '../../../../src/adapters/google';
import { Client, World } from './client';
import { SCENARIOS } from './scenarios';

/**
 * The decisions the engine made for each scripted chat before it matched chats on its
 * own outputs. Every later build must make the same ones: `UPDATE_GOLDENS=1` records
 * them, and only an accepted change of behaviour may be recorded again.
 */
const GOLDENS = path.resolve(__dirname, '..', '..', '..', 'fixtures', 'equivalence');
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-equivalence-'));

afterAll(() => {
	try {
		fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	} catch {
		// Left to the temp folder's own clean-up.
	}
});

for (const adapter of [claudeAdapter, codexAdapter, googleAdapter]) {
	describe(`the decisions for ${adapter.id}`, () => {
		for (const scenario of SCENARIOS) {
			it(`are today's for ${scenario.name}`, async () => {
				const file = path.join(GOLDENS, `${scenario.name}.${adapter.id}.json`);
				const recording = process.env.UPDATE_GOLDENS === '1';
				const golden = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as { requests: unknown; saved: unknown[] } : undefined;
				const world = new World(adapter, storageDir, golden?.saved);
				try {
					await scenario.run(world, new Client(world, scenario.mode));
				} finally {
					await world.close();
				}
				if (recording) {
					// The saved sessions stay the ones the first recording took, which the version 2 scenarios start from.
					fs.writeFileSync(file, `${JSON.stringify({ requests: world.log, saved: golden?.saved ?? world.snapshots }, undefined, '\t')}\n`, 'utf8');
					return;
				}
				expect(world.log).toEqual(golden?.requests);
			});
		}
	});
}
