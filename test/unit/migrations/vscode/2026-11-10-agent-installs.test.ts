import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import migration from '../../../../migrations/vscode/2026-11-10-agent-installs';
import { fakeVscode } from './fakeContext';

/** The failures a move cannot provoke on one volume: a rename that fails, and a copy that gives up. */
const fsControl = vi.hoisted(() => ({ crossDevice: false, copyFails: false }));

// moveFolder reaches fs through its own import of 'fs', so that is the module to swap.
vi.mock('fs', async importOriginal => {
	const actual = await importOriginal<typeof fs>();
	return {
		...actual,
		renameSync: (from: fs.PathLike, to: fs.PathLike) => {
			if (fsControl.crossDevice) {
				throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
			}
			actual.renameSync(from, to);
		},
		cpSync: (from: string | URL, to: string | URL, options?: fs.CopySyncOptions) => {
			if (fsControl.copyFails) {
				// What a copy that ran out of room leaves behind: a folder with some of the files.
				actual.mkdirSync(to, { recursive: true });
				throw new Error('no space left on device');
			}
			actual.cpSync(from, to, options);
		},
	};
});

const roots: string[] = [];

function tempRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-installs-'));
	roots.push(root);
	return root;
}

afterEach(() => {
	fsControl.crossDevice = false;
	fsControl.copyFails = false;
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
});

/** An install folder as the installers leave it: an entry file, the pid registry and a log. */
function writeInstall(dir: string, text: string): void {
	fs.mkdirSync(path.join(dir, 'agents', 'logs'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'entry.js'), text);
	fs.writeFileSync(path.join(dir, 'agents', 'pids.json'), text);
	fs.writeFileSync(path.join(dir, 'agents', 'logs', 'last.log'), text);
}

function readInstall(dir: string): { entry: string; pids: string; log: string } {
	return {
		entry: fs.readFileSync(path.join(dir, 'entry.js'), 'utf8'),
		pids: fs.readFileSync(path.join(dir, 'agents', 'pids.json'), 'utf8'),
		log: fs.readFileSync(path.join(dir, 'agents', 'logs', 'last.log'), 'utf8'),
	};
}

function setup(agentIds: readonly string[], state: Record<string, unknown> = {}) {
	const root = tempRoot();
	const source = path.join(root, 'global-storage');
	const agents = path.join(root, 'acp-hub', 'agents');
	const fake = fakeVscode({ globalStorageDir: source, agentsRoot: agents, agentIds, state });
	return { root, source, agents, fake };
}

describe('2026-11-10-agent-installs', () => {
	it('moves an agent folder with everything in it', async () => {
		const { source, agents, fake } = setup(['claude', 'codex']);
		writeInstall(path.join(source, 'claude'), 'claude');

		await migration.up(fake.vscodeContext);

		expect(readInstall(path.join(agents, 'claude'))).toEqual({ entry: 'claude', pids: 'claude', log: 'claude' });
		expect(fs.existsSync(path.join(source, 'claude'))).toBe(false);
		// One line for the agent that moved and one summary; codex had nothing to move.
		expect(fake.logs).toHaveLength(2);
		expect(fake.logs[0].message).toContain('claude');
		expect(fake.logs[1].message).toContain('1 of 2');
		expect(fake.logs[1].message).toContain(agents);
	});

	it('keeps an agent the shared root already has, and the old folder stays', async () => {
		const { source, agents, fake } = setup(['claude']);
		writeInstall(path.join(source, 'claude'), 'old');
		writeInstall(path.join(agents, 'claude'), 'new');

		await migration.up(fake.vscodeContext);

		expect(readInstall(path.join(agents, 'claude')).entry).toBe('new');
		// The source is not deleted: nothing proved the install there is a copy of the one kept.
		expect(readInstall(path.join(source, 'claude')).entry).toBe('old');
	});

	it('does nothing on a machine that never installed an agent', async () => {
		const { agents, fake } = setup(['claude', 'codex']);

		await migration.up(fake.vscodeContext);

		expect(fs.existsSync(agents)).toBe(false);
		expect(fake.logs).toHaveLength(1);
		expect(fake.logs[0].message).toContain('0 of 2');
	});

	it('is a no-op the second time', async () => {
		const { source, agents, fake } = setup(['claude']);
		writeInstall(path.join(source, 'claude'), 'claude');
		await migration.up(fake.vscodeContext);
		fake.logs.length = 0;

		await migration.up(fake.vscodeContext);

		expect(readInstall(path.join(agents, 'claude')).entry).toBe('claude');
		expect(fs.existsSync(path.join(source, 'claude'))).toBe(false);
		expect(fake.logs[0].message).toContain('0 of 1');
	});

	it('leaves the folder alone when the shared root is the extension\'s own folder', async () => {
		const root = tempRoot();
		// What openSharedStore settles on when the shared root cannot be written.
		const shared = path.join(root, 'global-storage');
		const agents = path.join(shared, 'agents');
		const fake = fakeVscode({ globalStorageDir: shared, agentsRoot: agents, agentIds: ['claude'] });
		writeInstall(path.join(shared, 'claude'), 'claude');

		await migration.up(fake.vscodeContext);

		expect(readInstall(path.join(shared, 'claude')).entry).toBe('claude');
		expect(fs.existsSync(path.join(agents, 'claude'))).toBe(false);
		expect(fake.logs).toEqual([]);
	});

	it('copies across volumes when the rename says the folder is on another one', async () => {
		const { source, agents, fake } = setup(['claude']);
		writeInstall(path.join(source, 'claude'), 'claude');
		fsControl.crossDevice = true;

		await migration.up(fake.vscodeContext);

		expect(readInstall(path.join(agents, 'claude'))).toEqual({ entry: 'claude', pids: 'claude', log: 'claude' });
		expect(fs.existsSync(path.join(source, 'claude'))).toBe(false);
	});

	it('keeps a source whose copy failed and throws, so the next activation can try again', async () => {
		const { source, agents, fake } = setup(['claude']);
		writeInstall(path.join(source, 'claude'), 'claude');
		fsControl.crossDevice = true;
		fsControl.copyFails = true;

		await expect(migration.up(fake.vscodeContext)).rejects.toThrow(/no space left/);

		expect(readInstall(path.join(source, 'claude')).entry).toBe('claude');
		// The half copy is gone, so it cannot pass for the install on the next run.
		expect(fs.existsSync(path.join(agents, 'claude'))).toBe(false);
	});

	it('skips when its old marker is set', async () => {
		const { source, agents, fake } = setup(['claude'], { 'acpHub.installsMigrated': true });
		writeInstall(path.join(source, 'claude'), 'claude');

		await migration.up(fake.vscodeContext);

		expect(fs.existsSync(path.join(source, 'claude'))).toBe(true);
		expect(fs.existsSync(path.join(agents, 'claude'))).toBe(false);
		expect(fake.logs).toEqual([]);
	});
});
