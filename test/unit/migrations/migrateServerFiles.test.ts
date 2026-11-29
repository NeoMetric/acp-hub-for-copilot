import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAdapter } from '../../../src/core/adapter';
import type { Migration } from '../../../src/core/migrations';
import { migrateServerFiles } from '../../../src/composition/headless';
import type { ServerMigrationContext } from '../../../migrations/server/context';

const roots: string[] = [];

afterEach(() => {
	for (const dir of roots.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
});

function newRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-server-migrate-'));
	roots.push(root);
	return root;
}

function appliedOf(root: string): unknown {
	if (!fs.existsSync(path.join(root, 'state.json'))) {
		return undefined;
	}
	const document = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')) as { values: Record<string, unknown> };
	return document.values['migrations.server'];
}

const quiet = (): void => undefined;

describe('migrateServerFiles', () => {
	it('hands a migration the root, the agent types without extra accounts, and the platform, and records it', async () => {
		const root = newRoot();
		let seen: ServerMigrationContext | undefined;
		const migration: Migration<ServerMigrationContext> = {
			id: '2026-11-29-probe',
			description: 'probe',
			up: async context => {
				seen = context;
			},
		};
		const adapters = [
			{ id: 'claude' },
			{ id: 'codex' },
			{ id: 'claude-work', installId: 'claude' },
		] as unknown as readonly AgentAdapter[];

		const report = await migrateServerFiles({ root, log: quiet, adapters, platform: 'linux', migrations: [migration] });

		expect(report.failed).toBeUndefined();
		expect(report.applied).toEqual(['2026-11-29-probe']);
		expect(seen?.root).toBe(path.resolve(root));
		expect(seen?.agentTypes).toEqual(['claude', 'codex']);
		expect(seen?.platform).toBe('linux');
		expect(typeof seen?.stopLeftovers).toBe('function');
		expect(appliedOf(root)).toEqual(['2026-11-29-probe']);
	});

	it('resolves with the failed migration when one throws', async () => {
		const root = newRoot();
		const migration: Migration<ServerMigrationContext> = {
			id: '2026-11-29-broken',
			description: 'broken',
			up: () => Promise.reject(new Error('boom')),
		};

		const report = await migrateServerFiles({ root, log: quiet, adapters: [], migrations: [migration] });

		expect(report.failed?.id).toBe('2026-11-29-broken');
	});

	it('records nothing when the migration list is empty', async () => {
		const root = newRoot();

		const report = await migrateServerFiles({ root, log: quiet, adapters: [], migrations: [] });

		expect(report.applied).toEqual([]);
		expect(report.failed).toBeUndefined();
		expect(appliedOf(root)).toBeUndefined();
	});
});
