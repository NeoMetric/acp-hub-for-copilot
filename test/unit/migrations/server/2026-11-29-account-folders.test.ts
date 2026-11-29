import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMigrationContext } from '../../../../migrations/server/context';
import { accountFolders } from '../../../../migrations/server/2026-11-29-account-folders';

// The migration reaches fs through its own import, so a failing rename is staged by mocking the module.
const failing = vi.hoisted(() => ({ rename: false }));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return {
		...actual,
		renameSync: vi.fn((from: string, to: string) => {
			if (failing.rename) {
				throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
			}
			actual.renameSync(from, to);
		}),
	};
});

const NOTICE = 'ACP Hub now keeps its own sign-in for each account, apart from your other apps. Sign in once; your chats are kept.';

describe('account folders migration', () => {
	let dir: string;
	let root: string;
	let home: string;
	let values: Map<string, unknown>;
	let config: Map<string, unknown>;
	let stopped: string[];
	let warnings: string[];

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-folders-'));
		root = path.join(dir, 'store');
		home = path.join(dir, 'home');
		fs.mkdirSync(root, { recursive: true });
		fs.mkdirSync(home, { recursive: true });
		values = new Map();
		config = new Map();
		stopped = [];
		warnings = [];
	});

	afterEach(() => {
		failing.rename = false;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function context(agentTypes: readonly string[] = ['claude', 'codex'], platform: NodeJS.Platform = process.platform): ServerMigrationContext {
		return {
			root,
			agentTypes,
			env: {},
			homedir: home,
			platform,
			config: {
				get: <T>(key: string) => config.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void config.set(key, value),
			},
			state: {
				get: <T>(key: string) => values.get(key) as T | undefined,
				update: async (key: string, value: unknown) => void values.set(key, value),
				keys: () => [...values.keys()],
			},
			log: (message, level) => {
				if (level === 'warn') {
					warnings.push(message);
				}
			},
			stopLeftovers: registryDir => {
				stopped.push(registryDir);
				return [];
			},
		};
	}

	function write(file: string, content = 'x'): void {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}

	function snapshot(folder: string): Record<string, string> {
		const found: Record<string, string> = {};
		const walk = (current: string): void => {
			for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
				const full = path.join(current, entry.name);
				if (entry.isDirectory()) {
					walk(full);
				} else {
					found[path.relative(folder, full)] = fs.readFileSync(full, 'utf8');
				}
			}
		};
		if (fs.existsSync(folder)) {
			walk(folder);
		}
		return found;
	}

	const encode = (folder: string): string => folder.replace(/^[A-Z]:/, d => d.toLowerCase()).replace(/[^a-zA-Z0-9]/g, '-');

	it('moves the account entries of a default and leaves the install', async () => {
		const old = path.join(root, 'agents', 'claude');
		for (const entry of ['workspace', 'logs', 'agents', 'claude-config']) {
			write(path.join(old, entry, 'f.txt'), entry);
		}
		write(path.join(old, 'v1', 'bin.exe'));

		await accountFolders.up(context());

		for (const entry of ['workspace', 'logs', 'agents', 'claude-config']) {
			expect(fs.readFileSync(path.join(root, 'accounts', 'claude', entry, 'f.txt'), 'utf8')).toBe(entry);
			expect(fs.existsSync(path.join(old, entry))).toBe(false);
		}
		expect(fs.existsSync(path.join(old, 'v1', 'bin.exe'))).toBe(true);
		expect(stopped).toContain(path.join(old, 'agents'));
	});

	it('moves an extra account whole', async () => {
		config.set('agentAccounts.claude', [{ id: 'claude', name: 'Default' }, { id: 'claude-k1', name: 'K', prefix: 'k', aliases: [] }]);
		write(path.join(root, 'agents', 'claude-k1', 'workspace', 'w.txt'), 'w');
		write(path.join(root, 'agents', 'claude-k1', 'odd.txt'), 'o');

		await accountFolders.up(context());

		expect(fs.readFileSync(path.join(root, 'accounts', 'claude-k1', 'workspace', 'w.txt'), 'utf8')).toBe('w');
		expect(fs.readFileSync(path.join(root, 'accounts', 'claude-k1', 'odd.txt'), 'utf8')).toBe('o');
		expect(fs.existsSync(path.join(root, 'agents', 'claude-k1'))).toBe(false);
	});

	describe('claude transcripts', () => {
		const oldWork = (): string => path.join(root, 'agents', 'claude', 'workspace');
		const newWork = (): string => path.join(root, 'accounts', 'claude', 'workspace');

		function seedHome(oldName: string): void {
			const project = path.join(home, '.claude', 'projects', oldName);
			write(path.join(project, 's1.jsonl'), 'one');
			write(path.join(project, 's1', 'x.json'), '{}');
			write(path.join(project, 's9.jsonl'), 'nine');
			write(path.join(home, '.claude', '.credentials.json'), 'secret');
			write(path.join(oldWork(), 'keep.txt'));
		}

		it('copies saved transcripts under the new encoded folder and leaves the previous config untouched', async () => {
			seedHome(encode(oldWork()));
			values.set('acpHub.savedSessions.claude', [{ sessionId: 's1' }]);
			const before = snapshot(path.join(home, '.claude'));

			await accountFolders.up(context());

			const target = path.join(root, 'accounts', 'claude', 'claude-config', 'projects', encode(newWork()));
			expect(fs.readFileSync(path.join(target, 's1.jsonl'), 'utf8')).toBe('one');
			expect(fs.readFileSync(path.join(target, 's1', 'x.json'), 'utf8')).toBe('{}');
			expect(fs.existsSync(path.join(target, 's9.jsonl'))).toBe(false);
			expect(snapshot(path.join(home, '.claude'))).toEqual(before);
		});

		it.skipIf(process.platform !== 'win32')('finds the old folder when only its case differs', async () => {
			seedHome(encode(oldWork()).toUpperCase());
			values.set('acpHub.savedSessions.claude', [{ sessionId: 's1' }]);

			await accountFolders.up(context(['claude'], 'win32'));

			const target = path.join(root, 'accounts', 'claude', 'claude-config', 'projects', encode(newWork()));
			expect(fs.existsSync(path.join(target, 's1.jsonl'))).toBe(true);
		});

		it('skips a saved session with no transcript', async () => {
			seedHome(encode(oldWork()));
			values.set('acpHub.savedSessions.claude', [{ sessionId: 'gone' }, { sessionId: 's1' }]);

			await accountFolders.up(context());

			expect(warnings).toHaveLength(1);
			const target = path.join(root, 'accounts', 'claude', 'claude-config', 'projects', encode(newWork()));
			expect(fs.existsSync(path.join(target, 's1.jsonl'))).toBe(true);
		});

		it('renames the project folder of an extra account', async () => {
			config.set('agentAccounts.claude', [{ id: 'claude-k1', name: 'K', prefix: 'k', aliases: [] }]);
			const oldName = encode(path.join(root, 'agents', 'claude-k1', 'workspace'));
			write(path.join(root, 'agents', 'claude-k1', 'claude-config', 'projects', oldName, 's1.jsonl'), 'one');

			await accountFolders.up(context());

			const projects = path.join(root, 'accounts', 'claude-k1', 'claude-config', 'projects');
			const newName = encode(path.join(root, 'accounts', 'claude-k1', 'workspace'));
			expect(fs.readFileSync(path.join(projects, newName, 's1.jsonl'), 'utf8')).toBe('one');
			expect(fs.existsSync(path.join(projects, oldName))).toBe(false);
		});
	});

	describe('default claude sign-in', () => {
		it('signs out a moved default and records the notice', async () => {
			write(path.join(root, 'agents', 'claude', 'workspace', 'f.txt'));
			values.set('signedIn.claude', true);

			await accountFolders.up(context());

			expect(values.get('signedIn.claude')).toBe(false);
			expect(values.get('accounts.signInNotice.claude')).toBe(NOTICE);
		});

		it('does not sign out an account that was not signed in', async () => {
			write(path.join(root, 'agents', 'claude', 'workspace', 'f.txt'));

			await accountFolders.up(context());

			expect(values.has('signedIn.claude')).toBe(false);
			expect(values.has('accounts.signInNotice.claude')).toBe(false);
		});
	});

	describe('entries on both sides', () => {
		it('replaces an existing sign-in folder with the old one and keeps other entries', async () => {
			write(path.join(root, 'agents', 'codex', 'codex-home', 'auth.json'), 'old');
			write(path.join(root, 'agents', 'codex', 'logs', 'a.log'), 'old log');
			fs.mkdirSync(path.join(root, 'accounts', 'codex', 'codex-home'), { recursive: true });
			write(path.join(root, 'accounts', 'codex', 'logs', 'a.log'), 'new log');

			await accountFolders.up(context());

			const account = path.join(root, 'accounts', 'codex');
			expect(snapshot(path.join(account, 'codex-home'))).toEqual({ 'auth.json': 'old' });
			expect(fs.readFileSync(path.join(account, 'logs', 'a.log'), 'utf8')).toBe('new log');
			expect(fs.readFileSync(path.join(account, 'logs', 'a.log.old'), 'utf8')).toBe('old log');
		});

		it('falls back to copying when a rename fails', async () => {
			write(path.join(root, 'agents', 'codex', 'codex-home', 'auth.json'), 'token');
			failing.rename = true;

			await accountFolders.up(context());

			expect(fs.readFileSync(path.join(root, 'accounts', 'codex', 'codex-home', 'auth.json'), 'utf8')).toBe('token');
			expect(fs.existsSync(path.join(root, 'agents', 'codex', 'codex-home'))).toBe(false);
		});
	});

	it('does not sign out or replace a sign-in when re-run after the user signed in again', async () => {
		write(path.join(root, 'agents', 'claude', 'workspace', 'f.txt'));
		values.set('signedIn.claude', true);
		await accountFolders.up(context());
		values.set('signedIn.claude', true);
		values.delete('accounts.signInNotice.claude');
		write(path.join(root, 'accounts', 'claude', 'claude-config', 'fresh.json'), 'fresh');
		write(path.join(root, 'agents', 'claude', 'claude-config', 'leftover.json'), 'old');

		await accountFolders.up(context());

		expect(values.get('signedIn.claude')).toBe(true);
		expect(values.has('accounts.signInNotice.claude')).toBe(false);
		expect(snapshot(path.join(root, 'accounts', 'claude', 'claude-config'))).toEqual({ 'fresh.json': 'fresh' });
	});

	it('moves the other accounts when one fails, then finishes on the next run', async () => {
		config.set('agentAccounts.claude', [{ id: 'claude-k1', name: 'K1', prefix: 'a', aliases: [] }, { id: 'claude-k2', name: 'K2', prefix: 'b', aliases: [] }]);
		write(path.join(root, 'agents', 'claude-k1', 'workspace', 'w.txt'), 'one');
		write(path.join(root, 'agents', 'claude-k2', 'workspace', 'w.txt'), 'two');
		write(path.join(root, 'agents', 'claude-k2', 'agents', 'p.json'), '{}');
		write(path.join(root, 'accounts', 'claude-k1'), 'in the way');

		await expect(accountFolders.up(context())).rejects.toThrow('claude-k1');

		expect(fs.readFileSync(path.join(root, 'accounts', 'claude-k2', 'workspace', 'w.txt'), 'utf8')).toBe('two');
		expect(values.get('accounts.folderMoved.claude-k2')).toBe(true);
		expect(values.has('accounts.folderMoved.claude-k1')).toBe(false);
		expect(stopped).toContain(path.join(root, 'agents', 'claude-k2', 'agents'));

		fs.rmSync(path.join(root, 'accounts', 'claude-k1'));
		await accountFolders.up(context());

		expect(fs.readFileSync(path.join(root, 'accounts', 'claude-k1', 'workspace', 'w.txt'), 'utf8')).toBe('one');
		expect(values.get('accounts.folderMoved.claude-k1')).toBe(true);
	});

	it('replaces a half-copied transcript', async () => {
		const oldWork = path.join(root, 'agents', 'claude', 'workspace');
		write(path.join(oldWork, 'keep.txt'));
		write(path.join(home, '.claude', 'projects', encode(oldWork), 's1.jsonl'), 'complete');
		values.set('acpHub.savedSessions.claude', [{ sessionId: 's1' }]);
		const target = path.join(root, 'accounts', 'claude', 'claude-config', 'projects', encode(path.join(root, 'accounts', 'claude', 'workspace')));
		write(path.join(target, 's1.jsonl.partial'), 'comp');

		await accountFolders.up(context());

		expect(snapshot(target)).toEqual({ 's1.jsonl': 'complete' });
	});

	it('changes nothing when run a second time', async () => {
		config.set('agentAccounts.claude', [{ id: 'claude-k1', name: 'K', prefix: 'k', aliases: [] }]);
		write(path.join(root, 'agents', 'claude', 'workspace', 'f.txt'));
		write(path.join(root, 'agents', 'claude', 'v1', 'bin.exe'));
		write(path.join(root, 'agents', 'codex', 'codex-home', 'auth.json'), 'token');
		write(path.join(root, 'agents', 'claude-k1', 'workspace', 'w.txt'));
		write(path.join(home, '.claude', 'projects', encode(path.join(root, 'agents', 'claude', 'workspace')), 's1.jsonl'), 'one');
		values.set('acpHub.savedSessions.claude', [{ sessionId: 's1' }]);
		values.set('signedIn.claude', true);
		await accountFolders.up(context());
		const after = snapshot(root);
		const state = new Map(values);
		warnings.length = 0;

		await accountFolders.up(context());

		expect(snapshot(root)).toEqual(after);
		expect(values).toEqual(state);
		expect(warnings).toEqual([]);
	});
});
