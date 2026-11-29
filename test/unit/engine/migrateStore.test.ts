import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateStore } from '../../../src/hosts/http/host';

const roots: string[] = [];

afterEach(() => {
	for (const dir of roots.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
});

describe('migrateStore', () => {
	it('brings the files of a store root up to date once, and records what ran', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-migrate-'));
		roots.push(root);
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { accounts: { claude: [{ id: 'claude', name: 'Default' }] } } }));
		const log = (): void => undefined;

		const first = await migrateStore({ root, log });
		const second = await migrateStore({ root, log });

		const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')) as { acpHub: Record<string, unknown> };
		expect(config.acpHub['agentAccounts']).toEqual({ claude: [{ id: 'claude', name: '', prefix: 'claude', aliases: [] }] });
		expect(first.failed).toBeUndefined();
		expect(first.applied).toContain('2026-11-29-account-records-forward');
		expect(second.applied).toEqual([]);
	});
});
