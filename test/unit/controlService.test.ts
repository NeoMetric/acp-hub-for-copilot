import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, InstallContext } from '../../src/core/adapter';
import { accountAdapter, type AccountRecord } from '../../src/core/accounts';
import { RpcError } from '../../src/engine/acp/protocol';
import { UsageStore } from '../../src/engine/chat/usage';
import { ControlService, type ConfigValue, type ControlHost, type ControlServiceOptions } from '../../src/engine/control/ControlService';
import type { ConfigReader, SecretStore, StateStore } from '../../src/engine/ports/state';

class MemoryState implements StateStore {
	readonly values = new Map<string, unknown>();

	get<T>(key: string): T | undefined {
		return this.values.get(key) as T | undefined;
	}

	async update(key: string, value: unknown): Promise<void> {
		this.values.set(key, value);
	}

	keys(): readonly string[] {
		return [...this.values.keys()];
	}
}

class MemorySecrets implements SecretStore {
	readonly values = new Map<string, string>();

	async get(id: string): Promise<string | undefined> {
		return this.values.get(id);
	}

	async set(id: string, value: string): Promise<void> {
		this.values.set(id, value);
	}

	async delete(id: string): Promise<void> {
		this.values.delete(id);
	}
}

class MemoryConfig implements ConfigReader {
	constructor(readonly values = new Map<string, unknown>()) { }

	get<T>(section: string): T | undefined {
		return this.values.get(section) as T | undefined;
	}
}

function adapter(id: string, extra: Partial<AgentAdapter> = {}): AgentAdapter {
	return {
		id,
		displayName: `Agent ${id}`,
		vendor: `acphub-${id}`,
		install: { kind: 'download', version: '1', find: async () => undefined, install: async () => '' },
		launch: () => ({ command: id, args: [], env: {} }),
		auth: [],
		settings: [{ key: 'level', type: 'enum', label: 'Level', description: '', default: 'low', options: ['low', 'high'] }],
		modelPolicy: {} as AgentAdapter['modelPolicy'],
		...extra,
	};
}

/** An agent the fake install puts on the machine, so its install state can change. */
function installable(id: string): AgentAdapter {
	let installed = false;
	const entry = `C:/agents/${id}/agent.exe`;
	return adapter(id, {
		install: {
			kind: 'download',
			version: '1',
			find: async () => installed ? entry : undefined,
			install: async (ctx: InstallContext) => {
				ctx.progress('Downloading', 0.5);
				installed = true;
				return entry;
			},
		},
	});
}

function hostCallbacks(overrides: Partial<ControlHost> = {}): ControlHost {
	return {
		signIn: vi.fn(async () => ({ ok: true })),
		showOutput: vi.fn(),
		launchOf: async () => ({ entryPath: 'agent', installDir: '', storageDir: '', settings: {}, workspaceFolder: '' }),
		confirmUninstall: vi.fn(async () => true),
		closeSessions: vi.fn(async () => { }),
		restartAgent: vi.fn(async () => { }),
		refreshAgent: vi.fn(),
		publishModels: vi.fn(async () => { }),
		prepareAgent: async () => true,
		askAgent: async () => undefined,
		...overrides,
	};
}

function setup(overrides: Partial<ControlServiceOptions> = {}) {
	const state = new MemoryState();
	const secrets = new MemorySecrets();
	const config = new MemoryConfig();
	const written: Array<{ key: string; value: ConfigValue }> = [];
	const host = hostCallbacks();
	const options: ControlServiceOptions = {
		adapters: [installable('a'), adapter('b')],
		state,
		secrets,
		settings: config,
		usage: new UsageStore(() => { }),
		install: {
			storageDir: 'test/unit/agents-that-never-were',
			extensionDir: 'test/unit',
			log: () => { },
			progress: () => { },
		},
		accountsDir: 'test/unit/accounts-that-never-were',
		writeConfig: async (key, value) => { written.push({ key, value }); },
		owners: () => [],
		reservedBases: () => new Set(),
		host,
		...overrides,
	};
	return { service: new ControlService(options), state, secrets, config, written, options, host: options.host };
}

describe('ControlService', () => {
	it.each([true, false])('clears the previous account before Google sign-in settles (success: %s)', async success => {
		let email = 'old@example.test';
		let finish!: (outcome: { ok: boolean }) => void;
		const signIn = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve; }));
		const signOut = vi.fn(async () => { email = ''; });
		const { service, state, options } = setup({
			adapters: [adapter('google', { usage: { read: async () => ({ windows: [{ label: 'Weekly', usedPercent: 50 }] }) } })],
			host: hostCallbacks({
				signIn,
				sharedSignIn: {
					agentId: 'google',
					readEmail: async () => email || undefined,
					signOut,
					isSigningIn: () => false,
					cancelSignIn: () => false,
				},
			}),
		});
		await service.refreshUsage('google');
		await vi.waitFor(() => expect(service.sharedSignIn('google')?.email).toBe('old@example.test'));

		const switching = service.switchAccount('google');
		await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce());
		expect(signOut).toHaveBeenCalledBefore(signIn);
		expect(state.get('signedIn.google')).toBe(false);
		expect(service.sharedSignIn('google')?.email).toBeUndefined();
		expect(options.usage.get('google').reading).toBeUndefined();
		expect(await service.switchAccount('google')).toMatchObject({ ok: false });

		email = success ? 'new@example.test' : '';
		finish({ ok: success });
		await expect(switching).resolves.toEqual({ ok: success });
		expect(await service.isSignedIn('google')).toBe(success);
		await vi.waitFor(() => expect(service.sharedSignIn('google')?.email).toBe(email || undefined));
	});

	it('lists the agents it drives', () => {
		const { service } = setup();
		expect(service.agents().map(item => item.id)).toEqual(['a', 'b']);
	});

	it('reports and changes the install state, forwarding the install progress', async () => {
		const { service, host } = setup();
		expect(await service.installState('a')).toBe('not-installed');
		expect(await service.installAction('a')).toEqual({ kind: 'install', version: '1' });

		const progress: Array<{ message: string; fraction?: number }> = [];
		await service.install('a', (message, fraction) => { progress.push({ message, fraction }); });

		expect(progress).toEqual([{ message: 'Downloading', fraction: 0.5 }, { message: 'Starting the agent...', fraction: undefined }]);
		expect(await service.installState('a')).toBe('installed');
		expect(await service.installAction('a')).toBeUndefined();
		expect(host.closeSessions).not.toHaveBeenCalled();
		expect(host.restartAgent).not.toHaveBeenCalled();
		expect(host.refreshAgent).toHaveBeenCalledWith('a');
		expect(host.publishModels).toHaveBeenCalledWith('a');
	});

	it('never replaces a configured command through a managed install', async () => {
		const custom = { ...installable('a'), findCommandOverride: () => 'custom-agent' };
		const { service } = setup({ adapters: [custom] });
		expect(await service.installAction('a')).toBeUndefined();
		await expect(service.install('a', () => {})).rejects.toThrow('managed externally');
	});

	it('refreshes every account sharing the updated runtime', async () => {
		const base = installable('a');
		const extra = accountAdapter(base, 'a-work', () => ({ id: 'a-work', name: 'Work', prefix: 'a-work', aliases: [] }));
		const { service, host } = setup({ adapters: [base, extra] });
		await service.install('a', () => {});
		expect(host.refreshAgent).toHaveBeenCalledWith('a');
		expect(host.refreshAgent).toHaveBeenCalledWith('a-work');
		expect(host.restartAgent).not.toHaveBeenCalled();
	});

	it('asks before uninstalling, stops the agent and reloads it', async () => {
		const { service, host } = setup();
		await service.install('a', () => { });
		expect(await service.uninstall('a')).toBe(true);
		expect(host.confirmUninstall).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
		expect(host.closeSessions).toHaveBeenCalledWith('a');
		expect(host.restartAgent).toHaveBeenCalledWith('a');
		expect(host.refreshAgent).toHaveBeenLastCalledWith('a');
		expect(host.publishModels).toHaveBeenCalledWith('a');
	});

	it('leaves the agent alone when the user declines the uninstall', async () => {
		const { service, host } = setup({ host: hostCallbacks({ confirmUninstall: async () => false }) });
		await service.install('a', () => { });
		expect(await service.uninstall('a')).toBe(false);
		expect(host.closeSessions).not.toHaveBeenCalled();
		expect(await service.installState('a')).toBe('installed');
	});

	it('signs in through the host', async () => {
		const { service, host } = setup();
		expect(await service.signIn('a')).toEqual({ ok: true });
		expect(host.signIn).toHaveBeenCalledWith('a');
	});
	it('reads the sign-in state the usage read wrote', async () => {
		const { service, state } = setup();
		expect(await service.isSignedIn('a')).toBeUndefined();

		await state.update('signedIn.a', true);
		expect(await service.isSignedIn('a')).toBe(true);
	});
	it('remembers what a usage read proved about the account', async () => {
		const read = vi.fn()
			.mockResolvedValueOnce({ windows: [{ label: '5h', usedPercent: 1 }] })
			.mockRejectedValueOnce(new RpcError('Authentication required', -32000));
		const { service, state } = setup({ adapters: [adapter('u', { usage: { read } })] });

		await service.refreshUsage('u');
		expect(state.get('signedIn.u')).toBe(true);
		expect(await service.isSignedIn('u')).toBe(true);

		await service.refreshUsage('u');
		expect(state.get('signedIn.u')).toBe(false);
	});

	it('marks the agent signed in and reads its usage after a sign-in succeeds', async () => {
		const read = vi.fn(async () => ({ windows: [] }));
		const { service, state } = setup({ adapters: [adapter('u', { usage: { read } })] });
		expect(await service.signIn('u')).toEqual({ ok: true });
		expect(state.get('signedIn.u')).toBe(true);
		await vi.waitFor(() => expect(read).toHaveBeenCalled());
	});

	it('returns the notice stored for an account and clears it after a sign-in', async () => {
		const { service, state } = setup();
		expect(service.signInNotice('a')).toBeUndefined();
		await state.update('accounts.signInNotice.a', 'Sign in again.');
		expect(service.signInNotice('a')).toBe('Sign in again.');

		await service.signIn('a');
		expect(service.signInNotice('a')).toBeUndefined();
		expect(state.get('accounts.signInNotice.a')).toBeUndefined();
	});

	it('keeps the notice when the sign-in fails', async () => {
		const { service, state } = setup({ host: hostCallbacks({ signIn: async () => ({ ok: false, message: 'no' }) }) });
		await state.update('accounts.signInNotice.a', 'Sign in again.');
		await service.signIn('a');
		expect(service.signInNotice('a')).toBe('Sign in again.');
	});

	it('clears the notice when a usage read proves the account signed in', async () => {
		const read = vi.fn(async () => ({ windows: [{ label: '5h', usedPercent: 1 }] }));
		const { service, state } = setup({ adapters: [adapter('u', { usage: { read } })] });
		await state.update('accounts.signInNotice.u', 'Sign in again.');

		await service.refreshUsage('u');
		await vi.waitFor(() => expect(service.signInNotice('u')).toBeUndefined());
	});

	it('leaves the state alone when the sign-in fails, and passes on the URL an agent asks for', async () => {
		const { service, state } = setup({ host: hostCallbacks({ signIn: async () => ({ ok: false, message: 'no' }) }) });
		expect(await service.signIn('a')).toEqual({ ok: false, message: 'no' });
		expect(state.get('signedIn.a')).toBeUndefined();

		const seen: Array<[string, unknown]> = [];
		const subscription = service.onSignInUrl((id, prompt) => seen.push([id, prompt]));
		service.reportSignInUrl('a', { url: 'https://example.test', message: 'Open it' });
		subscription.dispose();
		service.reportSignInUrl('a', undefined);
		expect(seen).toEqual([['a', { url: 'https://example.test', message: 'Open it' }]]);
	});

	it('reads the settings of an agent, with the adapter defaults', () => {
		const { service, config } = setup();
		expect(service.readSettings('a')).toEqual({ level: 'low' });
		config.values.set('agents.a.level', 'high');
		expect(service.readSettings('a')).toEqual({ level: 'high' });
	});

	it('writes a setting through to the config writer under the agent\'s key', async () => {
		const { service, written } = setup();
		await service.writeSetting('a', 'level', 'high');
		expect(written).toEqual([{ key: 'agents.a.level', value: 'high' }]);
	});

	it('reads and writes the settings that apply to every agent', async () => {
		const { service, config, written } = setup();
		expect(service.readGlobalSetting('resume.transcriptDetail')).toBeUndefined();
		config.values.set('resume.transcriptDetail', 'full');
		expect(service.readGlobalSetting('resume.transcriptDetail')).toBe('full');

		await service.writeGlobalSetting('resume.transcriptDetail', 'compact');
		expect(written).toEqual([{ key: 'resume.transcriptDetail', value: 'compact' }]);
	});

	it('enables an agent unless its setting says otherwise, and writes a change', async () => {
		const { service, config, written, host } = setup();
		expect(service.isEnabled('a')).toBe(true);

		config.values.set('agents.a.enabled', false);
		expect(service.isEnabled('a')).toBe(false);

		await service.setEnabled('a', true);
		expect(written).toEqual([{ key: 'agents.a.enabled', value: true }]);
		expect(host.refreshAgent).toHaveBeenCalledWith('a');
	});

	it('reports usage as unsupported for an agent that has no usage source, and reads one that has', async () => {
		const { service } = setup();
		expect(service.usage('b')).toEqual({ status: 'unsupported', extraWindows: [] });

		const read = vi.fn(async () => ({ windows: [{ label: '5h', usedPercent: 12 }] }));
		const withUsage = adapter('u', { usage: { read } });
		const reading = setup({ adapters: [withUsage] });
		await reading.service.refreshUsage('u');

		expect(read).toHaveBeenCalledTimes(1);
		expect(reading.service.usage('u').status).toBe('ok');
		expect(reading.service.usage('u').reading?.windows).toEqual([{ label: '5h', usedPercent: 12 }]);
	});

	it('starts the agent before reading its usage, and skips a read it cannot launch', async () => {
		const prepareAgent = vi.fn(async () => true);
		const askAgent = vi.fn(async () => 'reply');
		const withUsage = adapter('u', { usage: { read: async ctx => ({ windows: [{ label: '5h', usedPercent: await ctx.askAgent('limits') === 'reply' ? 10 : 0 }] }) } });
		const { service } = setup({ adapters: [withUsage], host: hostCallbacks({ prepareAgent, askAgent }) });

		await service.refreshUsage('u');
		expect(prepareAgent).toHaveBeenCalledWith('u');
		expect(askAgent).toHaveBeenCalledWith('u', 'limits');
		expect(service.usage('u').reading).toEqual({ windows: [{ label: '5h', usedPercent: 10 }] });

		const uninstalled = setup({ adapters: [withUsage], host: hostCallbacks({ launchOf: async () => undefined }) });
		await uninstalled.service.refreshUsage('u');
		expect(uninstalled.service.usage('u').status).toBe('idle');
	});

	it('saves the visible agents in the shared store', async () => {
		const { service, state } = setup();
		expect(service.visibleAgents()).toBeUndefined();
		await service.saveVisibleAgents(['a']);
		expect(service.visibleAgents()).toEqual(['a']);
		expect(state.keys()).toContain('sidebar.visibleAgents');
	});

	it('tells a listener when the usage of an agent changes', async () => {
		const withUsage = adapter('u', { usage: { read: async () => ({ windows: [{ label: '5h', usedPercent: 1 }] }) } });
		const { service } = setup({ adapters: [withUsage] });
		const seen: string[] = [];
		const listener = service.onUsageChange(id => { seen.push(id); });
		await service.refreshUsage('u');
		expect(seen).toEqual(['u', 'u']);
		listener.dispose();
		await service.refreshUsage('u');
		expect(seen).toEqual(['u', 'u']);
	});

	it('refuses an agent it does not drive', async () => {
		const { service } = setup();
		await expect(service.installState('nope')).rejects.toThrow('Unknown agent: nope');
	});
});

describe('ControlService accounts', () => {
	const support = { environment: (dir: string) => ({ HOME_DIR: dir }), inheritedCredentials: ['KEY'] };

	function withAccount(platform: NodeJS.Platform = 'win32', stored: unknown[] = [], extra: Partial<AgentAdapter> = {}, hostOverrides: Partial<ControlHost> = {}) {
		const base = adapter('base', {
			accounts: support,
			install: { kind: 'download', version: '1', find: async () => 'C:/agents/base/agent.exe', install: async () => '' },
			...extra,
		});
		const adapters = [base];
		const calls: string[] = [];
		const host = hostCallbacks({
			accountAdded: vi.fn((added: AgentAdapter) => { adapters.push(added); }),
			closeSessions: vi.fn(async (id: string) => { calls.push(`close ${id}`); }),
			accountRemoved: vi.fn(async (id: string) => { calls.push(`removed ${id}`); }),
			cancelSignIn: vi.fn(async () => { }),
			...hostOverrides,
		});
		const made = setup({ adapters, host, platform });
		// The config reads what the service writes, as the hosts' configs do.
		made.options.writeConfig = async (key, value) => { made.written.push({ key, value }); made.config.values.set(key, value); };
		(made.options as { owners: ControlServiceOptions['owners'] }).owners = () => (made.config.values.get('agentAccounts.base') as AccountRecord[] | undefined ?? []).map(record => ({
			key: record.id, kind: 'agent' as const, group: 'base', base: 'base', name: record.name, displayName: record.name, prefix: record.prefix, aliases: record.aliases,
		}));
		(made.options as { reservedBases: ControlServiceOptions['reservedBases'] }).reservedBases = () => new Set(['base', 'other']);
		if (stored.length > 0) { made.config.values.set('agentAccounts.base', stored); }
		return { ...made, base, calls };
	}

	const PERSONAL = { id: 'base', name: 'Personal', prefix: 'base-personal', aliases: [] };
	const DEFAULT = { id: 'base', name: '', prefix: 'base', aliases: [] };
	const TEAM = { id: 'base-k1k1k1', name: 'Team', prefix: 'base-team', aliases: [] };

	it('adds the first account under the type id once it signed in, and the next one as an extra account', async () => {
		const { service, written, host, state } = withAccount();
		await service.addAccount('base', 'Personal');
		expect(host.signIn).toHaveBeenCalledWith('base');
		expect(host.accountAdded).not.toHaveBeenCalled();
		expect(written).toContainEqual({ key: 'agentAccounts.base', value: [PERSONAL] });
		expect(service.isAdded('base')).toBe(true);

		await service.addAccount('base', 'Work');
		const added = (host.accountAdded as ReturnType<typeof vi.fn>).mock.calls[0][0] as AgentAdapter;
		expect(added).toMatchObject({ id: expect.stringMatching(/^base-[a-z0-9]{6}$/), accountName: 'Work' });
		expect(host.signIn).toHaveBeenCalledWith(added.id);
		expect(written).toContainEqual({ key: 'agentAccounts.base', value: [PERSONAL, { id: added.id, name: 'Work', prefix: 'base-work', aliases: [] }] });
		expect(host.refreshAgent).toHaveBeenCalledWith(added.id);
		expect(state.get(`signedIn.${added.id}`)).toBe(true);
		expect(service.addProgress('base')).toBeUndefined();
	});

	it('adds nothing when the sign-in is not finished, removes the extra account, and keeps why for the page', async () => {
		const { service, written, host } = withAccount('win32', [PERSONAL], {}, { signIn: vi.fn(async () => ({ ok: false, message: 'The browser was closed.' })) });
		await expect(service.addAccount('base', 'Work')).rejects.toThrow('The browser was closed.');
		expect(written.filter(entry => entry.key === 'agentAccounts.base')).toEqual([]);
		expect(host.accountRemoved).toHaveBeenCalledWith(expect.stringMatching(/^base-[a-z0-9]{6}$/));
		expect(service.addProgress('base')).toMatchObject({ name: 'Work', step: 'failed', message: 'The browser was closed.' });
		await service.cancelAddAccount('base');
		expect(service.addProgress('base')).toBeUndefined();
	});

	it('adds nothing when the usage of the signed-in account cannot be read', async () => {
		const read = vi.fn(async () => { throw new Error('no answer'); });
		const { service, written } = withAccount('win32', [], { usage: { read } });
		await expect(service.addAccount('base', 'Personal')).rejects.toThrow(/usage could not be read/);
		expect(written.filter(entry => entry.key === 'agentAccounts.base')).toEqual([]);
		expect(service.isAdded('base')).toBe(false);
	});

	it('takes the agent\'s own sign-in as the first account without asking again when its usage proves it', async () => {
		const read = vi.fn(async () => ({ windows: [{ label: '5h', usedPercent: 4 }] }));
		const { service, written, host } = withAccount('win32', [], { usage: { read } });
		await service.addAccount('base', 'Personal');
		expect(host.signIn).not.toHaveBeenCalled();
		expect(written).toContainEqual({ key: 'agentAccounts.base', value: [PERSONAL] });
	});

	it('stops a sign-in that waits when the add is cancelled, and stores nothing', async () => {
		let finish!: (outcome: { ok: boolean }) => void;
		const signIn = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve; }));
		const { service, written, host } = withAccount('win32', [PERSONAL], {}, { signIn });
		const adding = service.addAccount('base', 'Work');
		await vi.waitFor(() => expect(signIn).toHaveBeenCalled());
		const key = service.addProgress('base')!.accountId;
		expect(key).toMatch(/^base-[a-z0-9]{6}$/);
		expect(service.addProgress('base')).toMatchObject({ step: 'signIn' });

		await service.cancelAddAccount('base');
		expect(host.cancelSignIn).toHaveBeenCalledWith(key);
		finish({ ok: true });
		await adding;

		expect(written.filter(entry => entry.key === 'agentAccounts.base')).toEqual([]);
		expect(service.addProgress('base')).toBeUndefined();
		expect(host.accountRemoved).toHaveBeenCalledWith(key);
	});

	it('refuses an extra account for an agent that has none, or off Windows, but not a first one', async () => {
		const plain = setup({ platform: 'win32' });
		await expect(plain.service.addAccount('b', 'Work')).rejects.toThrow('Install');
		const mac = withAccount('darwin', [PERSONAL]);
		await expect(mac.service.addAccount('base', 'Work')).rejects.toThrow('more than one account');
		expect(mac.service.canAddAccount('base')).toBe(false);
		expect(withAccount('darwin').service.canAddAccount('base')).toBe(true);
	});

	it('refuses a name an account of the type already has', async () => {
		const { service } = withAccount('win32', [PERSONAL]);
		await expect(service.addAccount('base', 'personal')).rejects.toThrow(/already has an account named Personal/);
	});

	it('removes the first account without deleting the agent\'s own sign-in', async () => {
		const { service, written, host, state } = withAccount('win32', [PERSONAL]);
		await state.update('signedIn.base', true);
		await service.removeAccount('base');
		expect(host.accountRemoved).not.toHaveBeenCalled();
		expect(host.restartAgent).toHaveBeenCalledWith('base');
		expect(state.get('signedIn.base')).toBeUndefined();
		expect(written).toContainEqual({ key: 'agentAccounts.base', value: [] });
		expect(service.isAdded('base')).toBe(false);
	});

	it('removeAccount closes sessions before deleting the folder', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
		try {
			const folder = path.join(root, 'base-work');
			fs.mkdirSync(folder);
			const record = { id: 'base-work', name: 'Work', prefix: 'base-work', aliases: [] };
			const { service, calls, state, secrets, written, host, base, options } = withAccount('win32', [record]);
			(options.adapters as AgentAdapter[]).push(accountAdapter(base, record.id, () => record));
			(options as { accountsDir: string }).accountsDir = root;
			await secrets.set('base-work', 'k');
			for (const key of ['signedIn.base-work', 'server.models.base-work', 'acpHub.savedSessions.base-work', 'acpHub.forkNotice.base-work']) {
				await state.update(key, 'x');
			}
			(host.accountRemoved as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
				calls.push(`removed ${id}`, `folder exists: ${fs.existsSync(folder)}`);
			});

			await service.removeAccount('base-work');

			expect(calls).toEqual(['close base-work', 'removed base-work', 'folder exists: true']);
			expect(fs.existsSync(folder)).toBe(false);
			expect(await secrets.get('base-work')).toBeUndefined();
			for (const key of ['signedIn.base-work', 'server.models.base-work', 'acpHub.savedSessions.base-work', 'acpHub.forkNotice.base-work']) {
				expect(state.get(key)).toBeUndefined();
			}
			expect(written).toContainEqual({ key: 'agents.base-work', value: undefined });
			expect(written).toContainEqual({ key: 'agentAccounts.base', value: [] });
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('refuses to remove an account that was never added', async () => {
		const { service } = withAccount();
		await expect(service.removeAccount('base')).rejects.toThrow();
	});

	it('refuses to uninstall an account copy', async () => {
		const { service, base, options } = withAccount();
		(options.adapters as AgentAdapter[]).push(accountAdapter(base, 'base-work', () => ({ id: 'base-work', name: 'Work', prefix: 'base-work', aliases: [] })));
		await expect(service.uninstall('base-work')).rejects.toThrow();
	});

	it('writes a shared setting under the type', async () => {
		const { service, base, options, written } = withAccount();
		(options.adapters as AgentAdapter[]).push(accountAdapter(base, 'base-work', () => ({ id: 'base-work', name: 'Work', prefix: 'base-work', aliases: [] })));
		await service.writeSetting('base-work', 'level', 'high');
		await service.writeSetting('base-work', 'enabled', false);
		expect(written).toEqual([
			{ key: 'agents.base.level', value: 'high' },
			{ key: 'agents.base-work.enabled', value: false },
		]);
	});

	it('switches every account of a type off at once', async () => {
		const { service, written, host, config } = withAccount('win32', [{ id: 'base-work', name: 'Work', prefix: 'base-work', aliases: [] }]);
		await service.setAccountsEnabled('base', false);
		config.values.set('agents.base.accountsEnabled', false);
		expect(written).toEqual([{ key: 'agents.base.accountsEnabled', value: false }]);
		expect(host.refreshAgent).toHaveBeenCalledWith('base');
		expect(host.refreshAgent).toHaveBeenCalledWith('base-work');
		expect(service.accountsEnabled('base')).toBe(false);
	});

	it('refuses a name whose prefix another account or a reserved base uses', async () => {
		const { service, options } = withAccount('win32', [PERSONAL]);
		(options as { reservedBases: ControlServiceOptions['reservedBases'] }).reservedBases = () => new Set(['base', 'base-work']);
		await expect(service.addAccount('base', 'Work')).rejects.toThrow(/base-work\/. is already used/);
	});

	describe('an add in progress', () => {
		function pendingAdd() {
			let finish!: (outcome: { ok: boolean }) => void;
			const signIn = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve; }));
			const made = withAccount('win32', [PERSONAL], {}, { signIn });
			return { ...made, finish: (outcome = { ok: true }) => finish(outcome), signIn };
		}

		it('keeps its prefix from a rename', async () => {
			const { service, written, signIn, finish } = pendingAdd();
			const adding = service.addAccount('base', 'Work');
			await vi.waitFor(() => expect(signIn).toHaveBeenCalled());
			await expect(service.renameAccount('base', 'work')).rejects.toThrow(/base-work\/. is already used/);
			expect(written).toEqual([]);
			finish();
			await adding;
			expect(written.at(-1)!.value).toEqual([PERSONAL, expect.objectContaining({ name: 'Work', prefix: 'base-work' })]);
		});

		it('is dropped when a stored account took its prefix meanwhile', async () => {
			const { service, written, host, config, signIn, finish } = pendingAdd();
			const adding = service.addAccount('base', 'Work');
			await vi.waitFor(() => expect(signIn).toHaveBeenCalled());
			const key = service.addProgress('base')!.accountId;
			config.values.set('agentAccounts.base', [PERSONAL, { id: 'base-k2k2k2', name: 'Other', prefix: 'base-work', aliases: [] }]);
			finish();
			await expect(adding).rejects.toThrow(/base-work\/. is already used/);
			expect(written.some(entry => entry.key === 'agentAccounts.base' && JSON.stringify(entry.value).includes(key))).toBe(false);
			expect(host.accountRemoved).toHaveBeenCalledWith(key);
			expect(service.addProgress('base')).toMatchObject({ step: 'failed', message: expect.stringMatching(/already used/) });
		});
	});

	it('adds a nameless default, then an extra account, and refuses a second default', async () => {
		const { service, written, host } = withAccount();
		await service.addAccount('base', '');
		expect(written).toContainEqual({ key: 'agentAccounts.base', value: [DEFAULT] });
		await service.addAccount('base', 'Work');
		const added = (host.accountAdded as ReturnType<typeof vi.fn>).mock.calls[0][0] as AgentAdapter;
		expect(added.id).toMatch(/^base-[a-z0-9]{6}$/);
		expect(written.at(-1)).toEqual({ key: 'agentAccounts.base', value: [DEFAULT, { id: added.id, name: 'Work', prefix: 'base-work', aliases: [] }] });
		await expect(service.addAccount('base', '')).rejects.toThrow(/already has a default account/);
	});

	describe('renaming and old prefixes', () => {
		function withTwo(platform: NodeJS.Platform = 'win32') {
			const made = withAccount(platform, [DEFAULT, TEAM]);
			(made.options.adapters as AgentAdapter[]).push(accountAdapter(made.base, TEAM.id, () => TEAM));
			return made;
		}

		it('renames the default, keeps the old prefix as an alias, and neither closes sessions nor restarts', async () => {
			const { service, written, host } = withTwo();
			await service.renameAccount('base', 'Work');
			expect(written).toEqual([{ key: 'agentAccounts.base', value: [{ id: 'base', name: 'Work', prefix: 'base-work', aliases: ['base'] }, TEAM] }]);
			expect(host.refreshAgent).toHaveBeenCalledWith('base');
			expect(host.publishModels).toHaveBeenCalledWith('base');
			expect(host.closeSessions).not.toHaveBeenCalled();
			expect(host.restartAgent).not.toHaveBeenCalled();
		});

		it('restores the prefix and keeps the abandoned one as an alias when renamed back', async () => {
			const { service, written } = withTwo();
			await service.renameAccount('base', 'Work');
			await service.renameAccount('base', '');
			expect(written.at(-1)!.value).toEqual([{ ...DEFAULT, aliases: ['base-work'] }, TEAM]);
		});

		it('refuses a name another account has, an unknown key and an account that was not added', async () => {
			const { service, written } = withTwo();
			await expect(service.renameAccount('base', 'team')).rejects.toThrow(/already has an account named Team/);
			await expect(service.renameAccount('nope', 'x')).rejects.toThrow(/Unknown agent/);
			const other = withAccount();
			await expect(other.service.renameAccount('base', 'x')).rejects.toThrow(/not an account that was added/);
			expect(written).toEqual([]);
		});

		it('renames off Windows too', async () => {
			const { service, written } = withTwo('linux');
			await service.renameAccount('base', 'Work');
			expect(written).toHaveLength(1);
		});

		it('removes an old prefix, and ignores an unknown one', async () => {
			const { service, written, host } = withAccount('win32', [{ ...DEFAULT, aliases: ['base'] }]);
			await service.removeAccountAlias('base', 'nope');
			expect(written).toEqual([]);
			await service.removeAccountAlias('base', 'base');
			expect(written).toEqual([{ key: 'agentAccounts.base', value: [DEFAULT] }]);
			expect(host.refreshAgent).toHaveBeenCalledWith('base');
			expect(host.publishModels).toHaveBeenCalledWith('base');
		});

		it('does not promote another account when the default is removed', async () => {
			const { service, written } = withTwo();
			await service.removeAccount('base');
			expect(written).toContainEqual({ key: 'agentAccounts.base', value: [TEAM] });
		});
	});

	it('refuses to remove an account whose id leaves the account folder', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
		try {
			const victim = path.join(root, 'victim');
			fs.mkdirSync(victim);
			fs.mkdirSync(path.join(root, 'agents'));
			const bad = 'base-..\\..\\..\\victim';
			const { service, base, options } = withAccount();
			(options.adapters as AgentAdapter[]).push(accountAdapter(base, bad, () => ({ id: bad, name: 'Bad', prefix: bad, aliases: [] })));
			(options as { accountsDir: string }).accountsDir = path.join(root, 'agents');
			await expect(service.removeAccount(bad)).rejects.toThrow();
			expect(fs.existsSync(victim)).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('removing the default account deletes its accounts folder and leaves the install', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
		try {
			const folder = path.join(root, 'accounts', 'base');
			const install = path.join(root, 'agents', 'base');
			fs.mkdirSync(folder, { recursive: true });
			fs.mkdirSync(install, { recursive: true });
			const { service, options } = withAccount('win32', [PERSONAL]);
			(options as { accountsDir: string }).accountsDir = path.join(root, 'accounts');
			(options.install as { storageDir: string }).storageDir = path.join(root, 'agents');

			await service.removeAccount('base');

			expect(fs.existsSync(folder)).toBe(false);
			expect(fs.existsSync(install)).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
