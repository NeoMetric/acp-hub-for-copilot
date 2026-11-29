/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import type { StateStore } from '../engine/ports/state';
import type { Log } from './logging';

/** One step that brings an older store up to date, run once and recorded by its id. */
export interface Migration<C> {
	readonly id: string;
	/** One sentence: what it changes, for the log. */
	readonly description: string;
	up(context: C): Promise<void>;
}

/** What a run did: the ids it applied, and the one that failed, if any. */
export interface MigrationReport {
	readonly applied: readonly string[];
	readonly failed?: { readonly id: string; readonly error: unknown };
}

const LOCK_FILE = '.migrations.lock';
const LOCK_POLL_MS = 100;
const LOCK_STALE_MS = 5 * 60 * 1000;
/** How long the runner waits for the lock before it gives up and applies nothing. */
export const LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const LOCK_ID = '<lock>';

/** The state key that holds the ids a scope has applied. */
export function appliedKey(scope: string): string {
	return `migrations.${scope}`;
}

function processRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

function lockIsStale(lockPath: string): boolean {
	try {
		const held = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown; at?: unknown };
		if (typeof held.at === 'number' && Date.now() - held.at > LOCK_STALE_MS) {
			return true;
		}
		return typeof held.pid === 'number' && !processRunning(held.pid);
	} catch {
		// Unreadable: the owner may be mid-write, so judge by age alone.
		try {
			return Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
		} catch {
			return false;
		}
	}
}

/** Takes the lock and returns the exact content written, so release can tell the file is still ours. */
async function acquireLock(lockPath: string, timeoutMs: number): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const fd = fs.openSync(lockPath, 'wx');
			const content = JSON.stringify({ pid: process.pid, at: Date.now() });
			try {
				fs.writeSync(fd, content);
			} finally {
				fs.closeSync(fd);
			}
			return content;
		} catch (error) {
			// Windows reports EPERM, not EEXIST, while another process is deleting the lock.
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'EEXIST' && code !== 'EPERM') {
				throw error;
			}
		}
		if (lockIsStale(lockPath)) {
			fs.rmSync(lockPath, { force: true });
			continue;
		}
		if (Date.now() >= deadline) {
			throw new Error(`could not take the migration lock within ${timeoutMs} ms`);
		}
		await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
	}
}

function releaseLock(lockPath: string, content: string): void {
	try {
		if (fs.readFileSync(lockPath, 'utf8') === content) {
			fs.rmSync(lockPath, { force: true });
		}
	} catch {
		// Already gone or unreadable: nothing of ours to remove.
	}
}

function recorded(state: StateStore, scope: string): string[] {
	const value = state.get<unknown>(appliedKey(scope));
	return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Runs the migrations of one scope that the store has not recorded, in list
 * order. An id is recorded only after its `up` resolves. The first failure is
 * logged and ends the run, and is reported rather than thrown, so a failed
 * migration never keeps the hub from starting. One process runs at a time; one
 * that waited for the lock finds the work done.
 */
export async function runMigrations<C>(options: {
	scope: string;
	migrations: readonly Migration<C>[];
	context: C;
	state: StateStore;
	lockDir: string;
	log: Log;
	lockTimeoutMs?: number;
}): Promise<MigrationReport> {
	const { scope, migrations, context, state, lockDir, log } = options;
	const lockPath = path.join(lockDir, LOCK_FILE);
	let owned: string;
	try {
		fs.mkdirSync(lockDir, { recursive: true });
		owned = await acquireLock(lockPath, options.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		log(`Migrations skipped: lock ${lockPath} not taken: ${reason}`, 'error');
		return { applied: [], failed: { id: LOCK_ID, error } };
	}
	try {
		const done = recorded(state, scope);
		const applied: string[] = [];
		for (const migration of migrations) {
			if (done.includes(migration.id)) {
				continue;
			}
			try {
				await migration.up(context);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				log(`Migration ${migration.id} failed: ${reason}`, 'error');
				return { applied, failed: { id: migration.id, error } };
			}
			try {
				await state.update(appliedKey(scope), [...done, migration.id]);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				log(`Migration ${migration.id} ran but could not be recorded: ${reason}`, 'error');
				return { applied, failed: { id: migration.id, error } };
			}
			done.push(migration.id);
			applied.push(migration.id);
			log(`Migration ${migration.id}: ${migration.description}`, 'info');
		}
		return { applied };
	} finally {
		releaseLock(lockPath, owned);
	}
}
