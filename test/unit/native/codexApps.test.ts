import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanAppsOf } from '../../../src/adapters/native';
import { killProcessTree, scanCodexApps, type ScannedApp } from '../../../src/adapters/native/codexApps';

const fixture = path.resolve(__dirname, '../../fixtures/fake-codex-app-server.cjs');

/** Runs a scan of the fake server and keeps its process id, so a test can check the process is gone. */
function scan(mode: string, timeoutMs = 5000): { result: Promise<ScannedApp[]>; pid: () => number } {
	let pid = 0;
	const result = scanCodexApps({ command: process.execPath, args: [fixture], env: { ...(process.env as Record<string, string>), FAKE_MODE: mode }, timeoutMs, onSpawn: id => (pid = id) });
	return { result, pid: () => pid };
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
	for (let i = 0; i < 80; i++) {
		if (!alive(pid)) {
			return true;
		}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	return false;
}

describe('scanCodexApps', () => {
	it('groups the app tools by connector', async () => {
		expect(await scan('ok').result).toEqual([
			{ id: 'connector_gh', name: 'GitHub', tools: 3, names: ['github.comment', 'github.list_issues', 'github.open_pr'] },
			{ id: 'connector_pets', name: 'Pets', tools: 1, names: ['pets.feed'] },
		]);
	});

	it("an account that isn't signed in has no apps", async () => {
		expect(await scan('noauth').result).toEqual([]);
	});

	it('a scan that hangs times out and leaves no process', async () => {
		const run = scan('hang', 300);
		await expect(run.result).rejects.toThrow(/timed out/);
		expect(run.pid()).toBeGreaterThan(0);
		expect(await gone(run.pid())).toBe(true);
	});

	it('an aborted scan rejects at once and leaves no process', async () => {
		const aborter = new AbortController();
		let pid = 0;
		const result = scanCodexApps({ command: process.execPath, args: [fixture], env: { ...(process.env as Record<string, string>), FAKE_MODE: 'hang' }, timeoutMs: 30_000, signal: aborter.signal, onSpawn: id => (pid = id) });
		await new Promise(resolve => setTimeout(resolve, 200));

		aborter.abort();

		await expect(result).rejects.toThrow(/cancelled/);
		expect(await gone(pid)).toBe(true);
	});

	it('a process that ignores a polite stop still times out promptly and is removed', async () => {
		const run = scan('stubborn', 300);
		const started = Date.now();
		await expect(run.result).rejects.toThrow(/timed out/);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(await gone(run.pid())).toBe(true);
	});

	it('a crash and an error reject and leave no process', async () => {
		const crash = scan('crash');
		await expect(crash.result).rejects.toThrow(/exited/);
		expect(await gone(crash.pid())).toBe(true);
		const error = scan('error');
		await expect(error.result).rejects.toThrow(/status failed/);
		expect(await gone(error.pid())).toBe(true);
	});

	it.skipIf(process.platform !== 'win32')('a failed scan removes the whole process tree on Windows', async () => {
		const killed: number[] = [];
		let pid = 0;
		const result = scanCodexApps({
			command: process.execPath,
			args: [fixture],
			env: { ...(process.env as Record<string, string>), FAKE_MODE: 'hang' },
			timeoutMs: 300,
			onSpawn: id => (pid = id),
			killTree: (id, fallback) => {
				killed.push(id);
				killProcessTree(id, fallback);
			},
		});
		await expect(result).rejects.toThrow(/timed out/);
		expect(killed).toEqual([pid]);
		expect(await gone(pid)).toBe(true);
	});

	it('the process is gone after a good scan', async () => {
		const run = scan('ok');
		await run.result;
		expect(await gone(run.pid())).toBe(true);
	});

	it('only Codex has a scanner', () => {
		expect(scanAppsOf('codex')).toBeTypeOf('function');
		expect(scanAppsOf('claude')).toBeUndefined();
		expect(scanAppsOf('google')).toBeUndefined();
	});

	it('a missing command rejects', async () => {
		await expect(scanCodexApps({ command: path.join(__dirname, 'no-such-codex'), args: [], env: {}, timeoutMs: 2000 })).rejects.toThrow();
	});

	it('the Codex scanner rejects when the codex program cannot be found', async () => {
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-apps-'));
		try {
			const ctx = { entryPath: path.join(storageDir, 'no-install', 'index.js'), installDir: '', storageDir, settings: {}, workspaceFolder: '' };
			await expect(scanAppsOf('codex')!(ctx as never, 1000)).rejects.toThrow();
		} finally {
			fs.rmSync(storageDir, { recursive: true, force: true });
		}
	});
});
