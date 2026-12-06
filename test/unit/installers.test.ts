import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../../src/core/adapter';
import { accountAdapter } from '../../src/core/accounts';
import { canUninstall, findInstalled, findOnPath, getInstallAction, getInstallState, installAgent, uninstallAgent, type InstallEnvironment } from '../../src/core/installers';

const { runNpm } = vi.hoisted(() => ({ runNpm: vi.fn() }));
vi.mock('../../src/core/npm', async importOriginal => ({
	...await importOriginal<Record<string, unknown>>(),
	runNpm,
}));

let temp: string;
let env: InstallEnvironment;

beforeEach(() => {
	temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-install-é ü-'));
	const manifestDir = path.join(temp, 'extension', 'adapters', 'demo');
	fs.mkdirSync(manifestDir, { recursive: true });
	fs.writeFileSync(path.join(manifestDir, 'package.json'), '{}');
	fs.writeFileSync(path.join(manifestDir, 'package-lock.json'), '{"lock":1}');
	env = { storageDir: path.join(temp, 'storage'), extensionDir: path.join(temp, 'extension'), log: () => { }, progress: () => { } };
	runNpm.mockReset();
});

afterEach(() => {
	fs.rmSync(temp, { recursive: true, force: true });
});

function npmAdapter(): AgentAdapter {
	return {
		id: 'demo',
		displayName: 'Demo',
		install: { kind: 'npm', packageName: '@scope/demo-acp', version: '1.0.0', manifestDirectory: path.join('adapters', 'demo') },
	} as unknown as AgentAdapter;
}

/** Stands in for `npm ci`: lays out the package the way npm would. */
function fakeNpmCi(options: { withEntry: boolean }) {
	runNpm.mockImplementation((_args: string[], runOptions: { cwd: string }) => {
		const packageDir = path.join(runOptions.cwd, 'node_modules', '@scope', 'demo-acp');
		fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
		fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ bin: { demo: 'dist/index.js' } }));
		if (options.withEntry) {
			fs.writeFileSync(path.join(packageDir, 'dist', 'index.js'), '');
		}
		return Promise.resolve();
	});
}

describe('account copies', () => {
	it('installs an account copy into its type folder', async () => {
		fakeNpmCi({ withEntry: true });
		const copy = accountAdapter(npmAdapter(), 'demo-work', () => ({ id: 'demo-work', name: 'Work', prefix: 'demo-work', aliases: [] }));
		await installAgent(copy, env);
		const found = await findInstalled(copy, env);
		expect(found?.installDir.startsWith(path.join(env.storageDir, 'demo'))).toBe(true);
		expect(fs.existsSync(path.join(env.storageDir, 'demo-work'))).toBe(false);
	});
});

describe('npm install folder', () => {
	it('is the version folder that holds node_modules', async () => {
		fakeNpmCi({ withEntry: true });
		const installed = await installAgent(npmAdapter(), env);
		const found = await findInstalled(npmAdapter(), env);
		for (const result of [installed, found]) {
			expect(fs.existsSync(path.join(result!.installDir, 'node_modules', '@scope', 'demo-acp', 'package.json'))).toBe(true);
		}
	});
});

describe('uninstallAgent', () => {
	it('deletes the agent folder and leaves the other agents alone', async () => {
		fakeNpmCi({ withEntry: true });
		await installAgent(npmAdapter(), env);
		const other = path.join(env.storageDir, 'other');
		fs.mkdirSync(other, { recursive: true });
		expect(await getInstallState(npmAdapter(), env)).toBe('installed');

		await uninstallAgent(npmAdapter(), env);

		expect(fs.existsSync(path.join(env.storageDir, 'demo'))).toBe(false);
		expect(fs.existsSync(other)).toBe(true);
		expect(await getInstallState(npmAdapter(), env)).toBe('not-installed');
	});

	it('succeeds when nothing is installed', async () => {
		await expect(uninstallAgent(npmAdapter(), env)).resolves.toBeUndefined();
	});

	it('refuses to uninstall an account copy, which shares the type folder', async () => {
		fakeNpmCi({ withEntry: true });
		await installAgent(npmAdapter(), env);
		const copy = accountAdapter(npmAdapter(), 'demo-work', () => ({ id: 'demo-work', name: 'Work', prefix: 'demo-work', aliases: [] }));
		await expect(uninstallAgent(copy, env)).rejects.toThrow('account');
		expect(fs.existsSync(path.join(env.storageDir, 'demo'))).toBe(true);
	});

	it('refuses to remove a CLI the extension did not install', async () => {
		const cli = { id: 'cli', displayName: 'Cli', install: { kind: 'existing-cli', command: 'cli' } } as unknown as AgentAdapter;
		expect(canUninstall(cli)).toBe(false);
		await expect(uninstallAgent(cli, env)).rejects.toThrow('not installed by this extension');
	});
});

describe('configured commands', () => {
	it('uses an adapter command override before looking for its downloaded server', async () => {
		const agent = {
			id: 'demo', displayName: 'Demo',
			install: { kind: 'download', version: '1', find: vi.fn().mockResolvedValue(undefined), install: vi.fn() },
			findCommandOverride: (settings: { command?: string }) => settings.command,
		} as unknown as AgentAdapter;
		const result = await findInstalled(agent, { ...env, settings: { command: 'custom-server' } });
		expect(result?.entryPath).toBe('custom-server');
	});
});

describe('installation progress', () => {
	it('counts fetched tarballs against the lockfile, skipping other platforms and never reaching 100%', async () => {
		const other = process.platform === 'win32' ? 'linux' : 'win32';
		const entry = (name: string, extra: object = {}) => [`node_modules/${name}`, { resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, ...extra }];
		fs.writeFileSync(path.join(temp, 'extension', 'adapters', 'demo', 'package-lock.json'), JSON.stringify({
			packages: Object.fromEntries([['', {}], entry('a'), entry('b'), entry('c'), entry('d', { os: [other] })]),
		}));
		runNpm.mockImplementation((_args: string[], options: { cwd: string; onLine: (line: string) => boolean }) => {
			expect(options.onLine('npm http fetch GET 200 https://registry.npmjs.org/a/-/a-1.0.0.tgz 5ms (cache miss)')).toBe(true);
			expect(options.onLine('npm http fetch GET 200 https://registry.npmjs.org/a/-/a-1.0.0.tgz 5ms (cache miss)')).toBe(true);
			options.onLine('npm http fetch GET 200 https://registry.npmjs.org/b/-/b-1.0.0.tgz 5ms (cache miss)');
			options.onLine('npm http fetch GET 200 https://registry.npmjs.org/c/-/c-1.0.0.tgz 5ms (cache miss)');
			expect(options.onLine('npm http fetch GET 200 https://registry.npmjs.org/a-meta 5ms')).toBe(false);
			expect(options.onLine('npm http cache d@https://registry.npmjs.org/d/-/d-1.0.0.tgz 0ms (cache hit)')).toBe(true);
			const packageDir = path.join(options.cwd, 'node_modules', '@scope', 'demo-acp');
			fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
			fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ bin: { demo: 'dist/index.js' } }));
			fs.writeFileSync(path.join(packageDir, 'dist', 'index.js'), '');
			return Promise.resolve();
		});
		const report = vi.fn();
		await installAgent(npmAdapter(), env, report);
		const fractions = report.mock.calls.map(([update]) => update.fraction).filter(fraction => fraction !== undefined);
		expect(fractions).toEqual([33, 66, 99]);
	});

	it('reports npm progress and completion, including an already installed agent', async () => {
		fakeNpmCi({ withEntry: true });
		const report = vi.fn();
		await installAgent(npmAdapter(), env, report);
		expect(report.mock.calls.map(([update]) => update)).toEqual([
			{ agentId: 'demo', state: 'started' },
			{ agentId: 'demo', state: 'progress', message: 'Installing @scope/demo-acp@1.0.0' },
			{ agentId: 'demo', state: 'progress', message: 'Finalizing install...' },
			{ agentId: 'demo', state: 'completed' },
		]);
		report.mockClear();
		await installAgent(npmAdapter(), env, report);
		expect(report.mock.calls.map(([update]) => update.state)).toEqual(['started', 'completed']);
	});

	it('forwards download messages and reports failures without changing the thrown error', async () => {
		const failure = new Error('offline');
		const report = vi.fn();
		const progress = vi.fn();
		const adapter = {
			id: 'dl', displayName: 'Dl',
			install: { kind: 'download', version: '1', find: async () => undefined, install: async (ctx: { progress(message: string): void }) => { ctx.progress('Downloading'); throw failure; } },
		} as unknown as AgentAdapter;
		await expect(installAgent(adapter, { ...env, progress }, report)).rejects.toBe(failure);
		expect(progress).toHaveBeenCalledWith('Downloading', undefined);
		expect(report.mock.calls.map(([update]) => update)).toEqual([
			{ agentId: 'dl', state: 'started' },
			{ agentId: 'dl', state: 'progress', message: 'Downloading' },
			{ agentId: 'dl', state: 'failed', error: failure },
		]);
	});

	it('reports a failed update as failed while the previous installation stays usable', async () => {
		fakeNpmCi({ withEntry: true });
		await installAgent(npmAdapter(), env);
		fs.writeFileSync(path.join(env.extensionDir, 'adapters', 'demo', 'package-lock.json'), '{"lock":2}');
		runNpm.mockRejectedValue(new Error('offline'));
		const report = vi.fn();
		await expect(installAgent(npmAdapter(), env, report)).rejects.toThrow('offline');
		expect(report.mock.calls.at(-1)?.[0].state).toBe('failed');
		expect(await findInstalled(npmAdapter(), env)).toBeDefined();
	});
});

describe('npm agents', () => {
	it('keeps the newest usable runtime when several retained versions exist and a later update fails', async () => {
		fakeNpmCi({ withEntry: true });
		const pinned = (version: string) => ({ ...npmAdapter(), install: { ...npmAdapter().install, version } }) as AgentAdapter;
		await installAgent(pinned('2.3.0'), env);
		const newest = await installAgent(pinned('2.13.0'), env);
		fs.writeFileSync(path.join(env.extensionDir, 'adapters', 'demo', 'package-lock.json'), '{"lock":3}');
		runNpm.mockRejectedValue(new Error('offline'));
		await expect(installAgent(pinned('2.14.0'), env)).rejects.toThrow('offline');
		expect((await findInstalled(pinned('2.14.0'), env))?.entryPath).toBe(newest.entryPath);
	});

	it('keeps the new install and the newest previous one, removing older installs', async () => {
		fakeNpmCi({ withEntry: true });
		const lockfile = path.join(env.extensionDir, 'adapters', 'demo', 'package-lock.json');
		const first = await installAgent(npmAdapter(), env);
		fs.writeFileSync(lockfile, '{"lock":2}');
		const second = await installAgent(npmAdapter(), env);
		fs.writeFileSync(lockfile, '{"lock":3}');
		const third = await installAgent(npmAdapter(), env);
		expect(fs.existsSync(first.entryPath)).toBe(false);
		expect(fs.existsSync(second.entryPath)).toBe(true);
		expect(fs.existsSync(third.entryPath)).toBe(true);
	});

	it('offers install, then no action, then update for a changed lockfile even at the same version', async () => {
		expect(await getInstallAction(npmAdapter(), env)).toEqual({ kind: 'install', version: '1.0.0' });
		fakeNpmCi({ withEntry: true });
		const previous = await installAgent(npmAdapter(), env);
		expect(await getInstallAction(npmAdapter(), env)).toBeUndefined();
		fs.writeFileSync(path.join(env.extensionDir, 'adapters', 'demo', 'package-lock.json'), '{"lock":2}');
		expect(await getInstallAction(npmAdapter(), env)).toEqual({ kind: 'update', version: '1.0.0' });
		expect(await getInstallState(npmAdapter(), env)).toBe('installed');
		await installAgent(npmAdapter(), env);
		expect(fs.existsSync(previous.entryPath)).toBe(true);
		expect(await getInstallAction(npmAdapter(), env)).toBeUndefined();
	});

	it('does not offer managed operations for external commands or configured overrides', async () => {
		const external = { ...npmAdapter(), install: { kind: 'existing-cli', command: 'missing' } } as AgentAdapter;
		expect(await getInstallAction(external, env)).toBeUndefined();
		expect(await getInstallAction({ ...npmAdapter(), findCommandOverride: () => 'my-agent' }, env)).toBeUndefined();
	});

	it('is not installed before installing', async () => {
		expect(await getInstallState(npmAdapter(), env)).toBe('not-installed');
	});

	it('installs from the lockfile, finds the entry, and does not install twice', async () => {
		fakeNpmCi({ withEntry: true });

		const first = await installAgent(npmAdapter(), env);
		const second = await installAgent(npmAdapter(), env);

		expect(first.entryPath.endsWith(path.join('dist', 'index.js'))).toBe(true);
		expect(second.entryPath).toBe(first.entryPath);
		expect(runNpm).toHaveBeenCalledTimes(1);
		expect(runNpm.mock.calls[0][0]).toEqual(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=http']);
		expect(await getInstallState(npmAdapter(), env)).toBe('installed');
	});

	it('finds the previous installation after an upgrade fails', async () => {
		fakeNpmCi({ withEntry: true });
		const previous = await installAgent(npmAdapter(), env);
		fs.writeFileSync(path.join(env.extensionDir, 'adapters', 'demo', 'package-lock.json'), '{"lock":2}');
		runNpm.mockRejectedValue(new Error('offline'));
		await expect(installAgent(npmAdapter(), env)).rejects.toThrow('offline');
		expect((await findInstalled(npmAdapter(), env))?.entryPath).toBe(previous.entryPath);
	});

	it('stays not installed when npm fails', async () => {
		runNpm.mockRejectedValue(new Error('offline'));
		await expect(installAgent(npmAdapter(), env)).rejects.toThrow('offline');
		expect(await getInstallState(npmAdapter(), env)).toBe('not-installed');
	});

	it('stays not installed when the package has no entry point', async () => {
		fakeNpmCi({ withEntry: false });
		await expect(installAgent(npmAdapter(), env)).rejects.toThrow('no entry point');
		expect(await getInstallState(npmAdapter(), env)).toBe('not-installed');
	});
});

describe('download agents', () => {
	it('uses download update detection in the same install action pathway without downloading', async () => {
		const install = vi.fn();
		const needsUpdate = vi.fn(async () => true);
		const adapter = { ...npmAdapter(), install: { kind: 'download', version: '2', find: async () => 'old.exe', install, needsUpdate } } as AgentAdapter;
		expect(await getInstallAction(adapter, env)).toEqual({ kind: 'update', version: '2' });
		expect(install).not.toHaveBeenCalled();
		needsUpdate.mockResolvedValue(false);
		expect(await getInstallAction(adapter, env)).toBeUndefined();
	});

	it('hands the folder of the agent to the download functions', async () => {
		const program = path.join(temp, 'tool.exe');
		const seen: string[] = [];
		const adapter = {
			id: 'dl',
			displayName: 'Dl',
			install: {
				kind: 'download',
				version: '1',
				find: () => Promise.resolve(undefined),
				install: (ctx: { storageDir: string }) => { seen.push(ctx.storageDir); return Promise.resolve(program); },
			},
		} as unknown as AgentAdapter;

		const result = await installAgent(adapter, env);

		expect(result.entryPath).toBe(program);
		expect(seen).toEqual([path.join(env.storageDir, 'dl')]);
		expect(await findInstalled(adapter, env)).toBeUndefined();
	});

	it('reports an unsupported platform through the error the installer throws', async () => {
		const adapter = {
			id: 'dl',
			displayName: 'Dl',
			install: { kind: 'download', version: '1', find: () => Promise.resolve(undefined), install: () => Promise.reject(new Error('no build for this platform')) },
		} as unknown as AgentAdapter;
		await expect(installAgent(adapter, env)).rejects.toThrow('no build for this platform');
	});
});

describe('existing CLI agents', () => {
	it('finds a command on the PATH and says what is missing otherwise', async () => {
		const bin = path.join(temp, 'bin é');
		fs.mkdirSync(bin);
		const name = process.platform === 'win32' ? 'tool.cmd' : 'tool';
		fs.writeFileSync(path.join(bin, name), '');

		expect(findOnPath('tool', bin, '.CMD')?.toLowerCase()).toBe(path.join(bin, name).toLowerCase());
		expect(findOnPath('missing', bin, '.CMD')).toBeUndefined();

		const adapter = { id: 'cli', displayName: 'Cli', install: { kind: 'existing-cli', command: 'definitely-not-installed-xyz' } } as unknown as AgentAdapter;
		await expect(installAgent(adapter, env)).rejects.toThrow('definitely-not-installed-xyz');
	});
});
