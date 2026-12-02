import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanAppsOf } from '../../../src/adapters/native';
import { scanCodexApps } from '../../../src/adapters/native/codexApps';

const fixture = path.resolve(__dirname, '../../fixtures/fake-codex-app-server.cjs');

function scan(mode: string, timeoutMs = 5000) {
	return scanCodexApps({ command: process.execPath, args: [fixture], env: { ...(process.env as Record<string, string>), FAKE_MODE: mode }, timeoutMs });
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 40; i++) {
		if (!alive(pid)) {
			return true;
		}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	return false;
}

describe('scanCodexApps', () => {
	it('groups the app tools by connector', async () => {
		expect(await scan('ok')).toEqual([
			{ id: 'connector_gh', name: 'GitHub', tools: 3 },
			{ id: 'connector_pets', name: 'Pets', tools: 1 },
		]);
	});

	it("an account that isn't signed in has no apps", async () => {
		expect(await scan('noauth')).toEqual([]);
	});

	it('a scan that hangs times out and leaves no process', async () => {
		let pid = 0;
		const result = scanCodexApps({ command: process.execPath, args: [fixture], env: { ...(process.env as Record<string, string>), FAKE_MODE: 'hang' }, timeoutMs: 300, onSpawn: id => (pid = id) });
		await expect(result).rejects.toThrow(/timed out/);
		expect(pid).toBeGreaterThan(0);
		expect(await gone(pid)).toBe(true);
	});

	it('a crash and an error reject', async () => {
		await expect(scan('crash')).rejects.toThrow(/exited/);
		await expect(scan('error')).rejects.toThrow(/status failed/);
	});

	it('the process is gone after a good scan', async () => {
		let pid = 0;
		await scanCodexApps({ command: process.execPath, args: [fixture], env: { ...(process.env as Record<string, string>), FAKE_MODE: 'ok' }, timeoutMs: 5000, onSpawn: id => (pid = id) });
		expect(await gone(pid)).toBe(true);
	});

	it('only Codex has a scanner', () => {
		expect(scanAppsOf('codex')).toBeTypeOf('function');
		expect(scanAppsOf('claude')).toBeUndefined();
		expect(scanAppsOf('google')).toBeUndefined();
	});

	it('a missing command rejects', async () => {
		await expect(scanCodexApps({ command: path.join(__dirname, 'no-such-codex'), args: [], env: {}, timeoutMs: 2000 })).rejects.toThrow();
	});
});
