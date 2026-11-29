/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appliedKey, runMigrations, type Migration } from '../../../src/core/migrations';
import type { StateStore } from '../../../src/engine/ports/state';

function stateOver(map: Map<string, unknown>): StateStore {
	return {
		get: <T>(key: string) => map.get(key) as T | undefined,
		update: async (key, value) => {
			map.set(key, value);
		},
		keys: () => [...map.keys()],
	};
}

describe('runMigrations', () => {
	let dir: string;
	const messages: string[] = [];
	const log = (message: string) => {
		messages.push(message);
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'));
		messages.length = 0;
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function migration(id: string, ran: string[], up?: () => Promise<void>): Migration<null> {
		return {
			id,
			description: `does ${id}`,
			up: async () => {
				ran.push(id);
				await up?.();
			},
		};
	}

	it('runs pending migrations in order and records each after it resolves', async () => {
		const map = new Map<string, unknown>();
		const ran: string[] = [];
		const seenWhileRunning: unknown[] = [];
		const second = migration('b', ran, async () => {
			seenWhileRunning.push(map.get(appliedKey('s')));
		});
		const report = await runMigrations({
			scope: 's',
			migrations: [migration('a', ran), second],
			context: null,
			state: stateOver(map),
			lockDir: dir,
			log,
		});
		expect(ran).toEqual(['a', 'b']);
		expect(seenWhileRunning).toEqual([['a']]);
		expect(map.get('migrations.s')).toEqual(['a', 'b']);
		expect(report).toEqual({ applied: ['a', 'b'] });
		expect(messages.some((m) => m.includes('does a'))).toBe(true);
	});

	it('skips recorded ids and ignores recorded ids that are not in the list', async () => {
		const map = new Map<string, unknown>([['migrations.s', ['a', 'retired']]]);
		const ran: string[] = [];
		const report = await runMigrations({
			scope: 's',
			migrations: [migration('a', ran), migration('b', ran)],
			context: null,
			state: stateOver(map),
			lockDir: dir,
			log,
		});
		expect(ran).toEqual(['b']);
		expect(report.applied).toEqual(['b']);
		expect(map.get('migrations.s')).toEqual(['a', 'retired', 'b']);
	});

	it('stops at the first failure without recording it or throwing', async () => {
		const map = new Map<string, unknown>();
		const ran: string[] = [];
		const boom = new Error('boom');
		const report = await runMigrations({
			scope: 's',
			migrations: [
				migration('a', ran),
				migration('b', ran, async () => {
					throw boom;
				}),
				migration('c', ran),
			],
			context: null,
			state: stateOver(map),
			lockDir: dir,
			log: (message, level) => {
				messages.push(`${level ?? 'info'}:${message}`);
			},
		});
		expect(ran).toEqual(['a', 'b']);
		expect(report.applied).toEqual(['a']);
		expect(report.failed).toEqual({ id: 'b', error: boom });
		expect(map.get('migrations.s')).toEqual(['a']);
		expect(messages.some((m) => m.startsWith('error:') && m.includes('b'))).toBe(true);
	});

	it('reports a failure to record instead of throwing, and stops', async () => {
		const map = new Map<string, unknown>();
		const store = stateOver(map);
		const failing: StateStore = {
			...store,
			update: async (key, value) => {
				if ((value as string[]).includes('b')) {
					throw new Error('disk full');
				}
				await store.update(key, value);
			},
		};
		const ran: string[] = [];
		const report = await runMigrations({
			scope: 's',
			migrations: [migration('a', ran), migration('b', ran), migration('c', ran)],
			context: null,
			state: failing,
			lockDir: dir,
			log,
		});
		expect(ran).toEqual(['a', 'b']);
		expect(report.applied).toEqual(['a']);
		expect(report.failed?.id).toBe('b');
		expect(map.get('migrations.s')).toEqual(['a']);
		expect(fs.existsSync(path.join(dir, '.migrations.lock'))).toBe(false);
	});

	it('leaves a lock that another owner now holds', async () => {
		const lockPath = path.join(dir, '.migrations.lock');
		const theirs = JSON.stringify({ pid: process.pid + 1, at: Date.now() });
		await runMigrations({
			scope: 's',
			migrations: [
				migration('a', [], async () => {
					fs.writeFileSync(lockPath, theirs);
				}),
			],
			context: null,
			state: stateOver(new Map()),
			lockDir: dir,
			log,
		});
		expect(fs.readFileSync(lockPath, 'utf8')).toBe(theirs);
	});

	it('a second runner waits for the lock and applies nothing', async () => {
		const shared = new Map<string, unknown>();
		const ran: string[] = [];
		const slow = migration('a', ran, () => new Promise((resolve) => setTimeout(resolve, 300)));
		const options = { scope: 's', migrations: [slow], context: null, lockDir: dir, log };
		const [one, two] = await Promise.all([
			runMigrations({ ...options, state: stateOver(shared) }),
			runMigrations({ ...options, state: stateOver(shared) }),
		]);
		expect(ran).toEqual(['a']);
		expect([one.applied.length, two.applied.length].sort()).toEqual([0, 1]);
		expect(fs.existsSync(path.join(dir, '.migrations.lock'))).toBe(false);
	});

	it('takes over a lock left by a process that is not running', async () => {
		fs.writeFileSync(path.join(dir, '.migrations.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
		const ran: string[] = [];
		const report = await runMigrations({
			scope: 's',
			migrations: [migration('a', ran)],
			context: null,
			state: stateOver(new Map()),
			lockDir: dir,
			log,
		});
		expect(report.applied).toEqual(['a']);
		expect(fs.existsSync(path.join(dir, '.migrations.lock'))).toBe(false);
	});

	it('gives up on a lock it cannot take and applies nothing', async () => {
		const lockPath = path.join(dir, '.migrations.lock');
		const held = JSON.stringify({ pid: process.pid, at: Date.now() });
		fs.writeFileSync(lockPath, held);
		const ran: string[] = [];
		const report = await runMigrations({
			scope: 's',
			migrations: [migration('a', ran)],
			context: null,
			state: stateOver(new Map()),
			lockDir: dir,
			log,
			lockTimeoutMs: 300,
		});
		expect(report.failed?.id).toBe('<lock>');
		expect(report.applied).toEqual([]);
		expect(ran).toEqual([]);
		expect(messages.some((m) => m.includes(lockPath))).toBe(true);
		expect(fs.readFileSync(lockPath, 'utf8')).toBe(held);
	});
});
