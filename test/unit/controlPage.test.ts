import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../../src/core/adapter';
import type { InstallState } from '../../src/core/installers';
import type { AgentHostToolsPort, ControlSurface } from '../../src/engine/control/ControlService';
import type { UsageState } from '../../src/engine/chat/usage';
import { accountAdapter as extraAdapter, namedAdapter } from '../../src/core/accounts';
import { attentionOf } from '../../src/ui/attention';
import { ControlPage } from '../../src/ui/controlPage';
import type { AgentHostToolsView, ControlAction, ControlState, ModelsSurface, ServerSurface, ServerView, UsageHistorySurface, UsageHistoryView } from '../../src/ui/messages';

function fakeAdapter(id: string): AgentAdapter {
	return {
		id,
		displayName: `Agent ${id}`,
		install: { kind: 'npm' },
		auth: [],
		settings: [{ key: 'level', type: 'string', label: 'Level', description: '', default: 'low' }],
	} as unknown as AgentAdapter;
}

function fake(overrides: Partial<ControlSurface> = {}) {
	let usage: UsageState = { status: 'idle', extraWindows: [] };
	const listeners: Array<(agentId: string) => void> = [];
	const installed = new Map<string, InstallState>([['a', 'not-installed'], ['b', 'not-installed']]);
	const control: ControlSurface = {
		agents: () => [fakeAdapter('a'), fakeAdapter('b')],
		visibleAgents: () => ['a', 'b'],
		saveVisibleAgents: async () => { },
		installState: async id => installed.get(id) ?? 'not-installed',
		installAction: async () => undefined,
		install: vi.fn(async (id: string) => { installed.set(id, 'installed'); }),
		uninstall: vi.fn(async (id: string) => { installed.set(id, 'not-installed'); return true; }),
		isSignedIn: async () => undefined,
		signInNotice: () => undefined,
		signIn: async () => ({ ok: true }),
		submitSignInCode: () => false,
		readSettings: () => ({}),
		writeSetting: vi.fn(async () => { }),
		readGlobalSetting: () => undefined,
		writeGlobalSetting: vi.fn(async () => { }),
		isEnabled: () => true,
		setEnabled: async () => { },
		supportsAccounts: () => false,
		accounts: () => [],
		addAccount: async () => { },
		isAdded: () => true,
		canAddAccount: () => true,
		cancelAddAccount: async () => { },
		addProgress: () => undefined,
		removeAccount: async () => { },
		renameAccount: async () => { },
		removeAccountAlias: async () => { },
		accountsEnabled: () => true,
		setAccountsEnabled: async () => { },
		usage: () => usage,
		refreshUsage: async () => { },
		refresh: () => { },
		onUsageChange: listener => { listeners.push(listener); return { dispose() { } }; },
		...overrides,
	};
	const read = (next: UsageState) => {
		usage = next;
		listeners.forEach(listener => listener('a'));
	};
	return { control, read };
}

/** A page over a fake surface, with a listener that records every snapshot it publishes. */
function setup(overrides: Partial<ControlSurface> = {}, usage?: UsageHistorySurface) {
	const surface = fake(overrides);
	const host = { openExternal: vi.fn(async () => { }), copyToClipboard: vi.fn(async () => { }) };
	const page = new ControlPage(surface.control, host, undefined, usage);
	const states: ControlState[] = [];
	page.onState(state => { states.push(state); });
	const last = (): ControlState => states[states.length - 1];
	const card = (id: string) => last().agents.find(item => item.id === id)!;
	return { ...surface, ...host, page, states, last, card };
}

describe('ControlPage usage history', () => {
	it('carries server install actions for hidden agents without a banner, and exposes them after install', async () => {
		const { page, control, last } = setup({ visibleAgents: () => [], installAction: async () => ({ kind: 'install', version: '2' }) });
		await page.handle({ type: 'ready' });
		expect(last().agents[0].installAction).toEqual({ kind: 'install', version: '2' });
		expect(attentionOf(last().agents)).toBeUndefined();
		await page.handle({ type: 'install', agentId: 'a' });
		expect(control.install).toHaveBeenCalledWith('a', expect.any(Function));
		expect(last().agents[0].visible).toBe(true);
	});

	const sample: UsageHistoryView = {
		retentionDays: 30,
		agents: [{ id: 'a', name: 'Agent a' }],
		workspaces: [{ id: '/repo', name: 'repo' }],
		days: [{ d: '2026-11-10', w: 0, a: 0, v: [1, 2, 3, 4] }],
		weeks: [],
		today: [],
		empty: false,
	};

	function history(): UsageHistorySurface {
		return { view: vi.fn(async () => sample), setRetentionDays: vi.fn(async () => { }), onDidChange: () => () => { } };
	}

	it('offers no usage view when the host has no ledger', async () => {
		expect((await setup().page.state()).usage).toBeUndefined();
	});

	it('carries the usage view in the snapshot', async () => {
		expect((await setup({}, history()).page.state()).usage).toEqual(sample);
	});

	it('asks the host for the retention the page chose, then redraws', async () => {
		const usage = history();
		const { page } = setup({}, usage);
		await page.handle({ type: 'setRetentionDays', days: 14 });
		expect(usage.setRetentionDays).toHaveBeenCalledWith(14);
		expect(usage.view).toHaveBeenCalled();
	});

	it('ignores a retention the page asks for when the host keeps no history', async () => {
		const { page } = setup();
		await expect(page.handle({ type: 'setRetentionDays', days: 14 })).resolves.toBeUndefined();
	});
});

describe('ControlPage server', () => {
	const VIEW: ServerView = { port: 8791, savedPort: 8791, url: 'http://127.0.0.1:8791/?token=abc', portFromEnv: false, alive: true };

	function withServer(overrides: Partial<ServerView> = {}) {
		const view = { ...VIEW, ...overrides };
		const server: ServerSurface = { view: () => view, setPort: vi.fn(async () => { }), restart: vi.fn() };
		const surface = fake();
		const host = { openExternal: vi.fn(async () => { }), copyToClipboard: vi.fn(async () => { }) };
		const page = new ControlPage(surface.control, host, undefined, undefined, server);
		const states: ControlState[] = [];
		page.onState(state => { states.push(state); });
		return { page, server, states };
	}

	it('offers no server view when the host does not describe its server', async () => {
		expect((await setup().page.state()).server).toBeUndefined();
	});

	it('carries the server in the snapshot', async () => {
		expect((await withServer().page.state()).server).toEqual(VIEW);
	});

	it('saves the port the page chose, then redraws', async () => {
		const { page, server, states } = withServer();
		await page.handle({ type: 'setServerPort', port: 9100 });
		expect(server.setPort).toHaveBeenCalledWith(9100);
		expect(states.length).toBeGreaterThan(0);
	});

	it.each([0, 70_000, 80.5, Number.NaN, -1])('does not save %s as the port', async port => {
		const { page, server } = withServer();
		await page.handle({ type: 'setServerPort', port });
		expect(server.setPort).not.toHaveBeenCalled();
	});

	it('does not save a port while ACP_HUB_PORT names it', async () => {
		const { page, server } = withServer({ portFromEnv: true });
		await page.handle({ type: 'setServerPort', port: 9100 });
		expect(server.setPort).not.toHaveBeenCalled();
	});

	it('restarts the server when the page asks', async () => {
		const { page, server } = withServer();
		await page.handle({ type: 'restartServer' });
		expect(server.restart).toHaveBeenCalledTimes(1);
	});

	it('ignores both actions when the host has no server surface', async () => {
		const { page } = setup();
		await expect(page.handle({ type: 'setServerPort', port: 9100 })).resolves.toBeUndefined();
		await expect(page.handle({ type: 'restartServer' })).resolves.toBeUndefined();
	});
});

describe('ControlPage agent host', () => {
	const VIEW: AgentHostToolsView = {
		panels: [{ accountId: 'codex', title: 'Codex', scans: true, scanning: false, groups: [], hubGroups: [], offCount: 0 }],
	};

	function withTools() {
		let change: () => void = () => { };
		const tools: AgentHostToolsPort = {
			view: vi.fn(() => VIEW),
			onDidChange: vi.fn(listener => { change = listener; return () => { }; }),
			setGroup: vi.fn(async () => { }),
			setHubGroup: vi.fn(async () => { }),
			setApp: vi.fn(async () => { }),
			scan: vi.fn(async () => { }),
			markSeen: vi.fn(async () => { }),
			newApps: vi.fn(() => []),
		};
		const { page, states } = setup({ agentHostTools: () => tools });
		return { page, tools, states, change: () => change() };
	}

	it('offers no agent host view when the host has no tools service', async () => {
		expect((await setup().page.state()).agentHost).toBeUndefined();
	});

	it('carries the tools view in the snapshot', async () => {
		expect((await withTools().page.state()).agentHost).toEqual(VIEW);
	});

	it('hands the switches to the service with the same arguments', async () => {
		const { page, tools } = withTools();
		await page.handle({ type: 'setToolGroup', accountId: 'codex', groupId: 'web', on: false });
		await page.handle({ type: 'setToolApp', accountId: 'codex', appId: 'github', on: true });
		await page.handle({ type: 'rescanApps', accountId: 'codex' });
		await page.handle({ type: 'setHubGroup', accountId: 'codex', groupId: 'sessions', on: false });
		await page.handle({ type: 'setHubGroup', accountId: 'codex', groupId: '', on: false });
		expect(tools.setHubGroup).toHaveBeenCalledTimes(1);
		expect(tools.setHubGroup).toHaveBeenCalledWith('codex', 'sessions', false);
		expect(tools.setGroup).toHaveBeenCalledWith('codex', 'web', false);
		expect(tools.setApp).toHaveBeenCalledWith('codex', 'github', true);
		expect(tools.scan).toHaveBeenCalledWith('codex');
	});

	it('marks the apps seen when the view opens', async () => {
		const { page, tools } = withTools();
		await page.handle({ type: 'showAgentHost' });
		expect(tools.markSeen).toHaveBeenCalledTimes(1);
	});

	it('rejects a malformed action', async () => {
		const { page, tools } = withTools();
		await page.handle({ type: 'setToolGroup', groupId: 'web', on: false } as unknown as ControlAction);
		await page.handle({ type: 'setToolApp', accountId: 'codex', appId: 'github', on: 'no' } as unknown as ControlAction);
		await page.handle({ type: 'rescanApps' } as unknown as ControlAction);
		await page.handle({ type: 'setToolGroup', accountId: '', groupId: 'web', on: false });
		await page.handle({ type: 'setToolGroup', accountId: 'codex', groupId: '', on: false });
		await page.handle({ type: 'setToolApp', accountId: 'codex', appId: '', on: false });
		await page.handle({ type: 'rescanApps', accountId: '' });
		expect(tools.setGroup).not.toHaveBeenCalled();
		expect(tools.setApp).not.toHaveBeenCalled();
		expect(tools.scan).not.toHaveBeenCalled();
	});

	it('ignores the actions when the host has no tools service', async () => {
		const { page } = setup();
		await expect(page.handle({ type: 'setToolGroup', accountId: 'codex', groupId: 'web', on: false })).resolves.toBeUndefined();
		await expect(page.handle({ type: 'showAgentHost' })).resolves.toBeUndefined();
	});

	it('draws again when the tools change', async () => {
		const { states, change } = withTools();
		change();
		await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));
	});
});

describe('ControlPage models', () => {
	const VIEW = { agents: [{ agentId: 'a', provider: { name: 'Agent a', default: 'Agent a' }, models: [{ value: 'm', name: 'M', default: 'M' }] }] };

	function withModels(overrides: Partial<ModelsSurface> = {}) {
		const models: ModelsSurface = {
			view: async () => VIEW,
			setProviderName: vi.fn(async () => 'provider saved'),
			setModelName: vi.fn(async () => 'model saved'),
			refresh: vi.fn(async () => 'refreshed'),
			...overrides,
		};
		const host = { openExternal: async () => { }, copyToClipboard: async () => { } };
		return { models, page: new ControlPage(fake().control, host, models) };
	}

	it('has no models in its state when the host offers none', async () => {
		const { page } = setup();
		expect((await page.state()).models).toBeUndefined();
	});

	it('draws the models and runs the three actions, showing each notice', async () => {
		const { page, models } = withModels();
		expect((await page.state()).models).toEqual(VIEW);

		await page.handle({ type: 'setProviderName', agentId: 'a', name: 'Mine' });
		expect(models.setProviderName).toHaveBeenCalledWith('a', 'Mine');
		expect((await page.state()).notice).toBe('provider saved');

		await page.handle({ type: 'setModelName', agentId: 'a', model: 'm', name: 'Mine' });
		expect(models.setModelName).toHaveBeenCalledWith('a', 'm', 'Mine');
		expect((await page.state()).notice).toBe('model saved');

		await page.handle({ type: 'refreshModels' });
		expect(models.refresh).toHaveBeenCalled();
		expect((await page.state()).notice).toBe('refreshed');
	});

	it('reports that it is refreshing until the refresh ends', async () => {
		let finish: (notice: string) => void = () => undefined;
		const { page } = withModels({ refresh: () => new Promise<string>(resolve => { finish = resolve; }) });
		const states: ControlState[] = [];
		page.onState(state => { states.push(state); });

		const running = page.handle({ type: 'refreshModels' });
		await vi.waitFor(() => expect(states.at(-1)?.refreshing).toBe(true));
		expect((await page.state()).refreshing).toBe(true);

		finish('done');
		await running;

		expect(states.at(-1)).toMatchObject({ refreshing: false, notice: 'done' });
	});

	it('shows a failure as the notice', async () => {
		const { page } = withModels({ refresh: async () => { throw new Error('disk full'); } });

		await page.handle({ type: 'refreshModels' });

		expect((await page.state()).notice).toBe('disk full');
	});
});

describe('ControlPage', () => {
	it('drops the sign-in complaint once a usage read proves the account', async () => {
		const { page, read } = setup({ signIn: async () => ({ ok: false, message: 'Run this in a terminal.' }) });

		await page.handle({ type: 'signIn', agentId: 'a' });
		expect((await page.state()).agents[0].error).toBe('Run this in a terminal.');

		read({ status: 'ok', extraWindows: [], signedIn: true });
		expect((await page.state()).agents[0].error).toBeUndefined();
	});

	it('keeps the complaint while a read proves nothing', async () => {
		const { page, read } = setup({ signIn: async () => ({ ok: false, message: 'Run this in a terminal.' }) });

		await page.handle({ type: 'signIn', agentId: 'a' });
		read({ status: 'unavailable', extraWindows: [] });
		expect((await page.state()).agents[0].error).toBe('Run this in a terminal.');
	});

	it('passes the example model names of an agent to its card', async () => {
		const { page } = setup({ agents: () => [{ ...fakeAdapter('a'), exampleModels: ['sonnet', 'opus'] }, fakeAdapter('b')] });

		const [a, b] = (await page.state()).agents;
		expect(a.exampleModels).toEqual(['sonnet', 'opus']);
		expect('exampleModels' in b).toBe(false);
	});

	it('publishes a state with every adapter on ready', async () => {
		const { page, last } = setup();

		await page.handle({ type: 'ready' });
		expect(last().agents.map(item => item.id)).toEqual(['a', 'b']);
		expect(last().agents[0].settings[0].value).toBe('low');
	});

	it('shows a sign-in page, opens it, and copies or reopens only the stored URL', async () => {
		const { page, openExternal, copyToClipboard, card } = setup();

		page.showSignInUrl('a', { url: 'https://example.com/device', message: 'Enter code ABCD' });
		await page.handle({ type: 'ready' });
		expect(openExternal).toHaveBeenCalledWith('https://example.com/device');
		expect(card('a').signInUrl).toEqual({ url: 'https://example.com/device', message: 'Enter code ABCD' });

		await page.handle({ type: 'copySignInUrl', agentId: 'a' });
		expect(copyToClipboard).toHaveBeenCalledWith('https://example.com/device');
		await page.handle({ type: 'copySignInUrl', agentId: 'b' });
		expect(copyToClipboard).toHaveBeenCalledTimes(1);

		page.showSignInUrl('a', undefined);
		await page.handle({ type: 'ready' });
		expect(card('a').signInUrl).toBeUndefined();
	});

	it('hands a pasted sign-in code to the surface, and says so when no sign-in waits for it', async () => {
		const submitSignInCode = vi.fn((_agentId: string, code: string) => code === 'good');
		const { page, card } = setup({ submitSignInCode });

		await page.handle({ type: 'submitSignInCode', agentId: 'a', code: 'good' });
		expect(submitSignInCode).toHaveBeenCalledWith('a', 'good');
		await page.handle({ type: 'ready' });
		expect(card('a').error).toBeUndefined();

		await page.handle({ type: 'submitSignInCode', agentId: 'a', code: 'late' });
		expect(card('a').error).toMatch(/No sign-in is waiting/);
	});

	it('writes a known global setting and ignores an unknown one', async () => {
		const { page, control } = setup();

		await page.handle({ type: 'setGlobalSetting', key: 'resume.transcriptDetail', value: 'full' });
		await page.handle({ type: 'setGlobalSetting', key: 'somethingElse', value: 'x' });
		expect(control.writeGlobalSetting).toHaveBeenCalledTimes(1);
		expect(control.writeGlobalSetting).toHaveBeenCalledWith('resume.transcriptDetail', 'full');
	});

	it('initially shows installed agents and persists additions and removals', async () => {
		const save = vi.fn(async (_ids: string[]) => { });
		const { page, last } = setup({
			visibleAgents: () => undefined,
			saveVisibleAgents: save,
			installState: async id => id === 'a' ? 'installed' : 'not-installed',
		});

		await page.handle({ type: 'ready' });
		expect(last().agents.filter(item => item.visible).map(item => item.id)).toEqual(['a']);
		await page.handle({ type: 'addAgent', agentId: 'b' });
		expect(save).toHaveBeenLastCalledWith(['a', 'b']);
		await page.handle({ type: 'removeAgent', agentId: 'a' });
		expect(save).toHaveBeenLastCalledWith(['b']);
		expect(last().agents.filter(item => item.visible).map(item => item.id)).toEqual(['b']);
	});

	it('installs once and publishes busy then installed', async () => {
		const { page, control, states, card } = setup();

		await page.handle({ type: 'install', agentId: 'a' });
		expect(control.install).toHaveBeenCalledTimes(1);
		expect(states.length).toBe(2);
		expect(states[0].agents.find(item => item.id === 'a')!.install).toBe('installing');
		expect(states[0].agents.find(item => item.id === 'a')!.busy).toBeTruthy();
		expect(card('a').install).toBe('installed');
		expect(card('a').busy).toBeUndefined();
	});

	it('uninstalls an agent and shows it as not installed', async () => {
		const { page, control, card } = setup();

		await page.handle({ type: 'install', agentId: 'a' });
		expect(card('a').removable).toBe(true);
		await page.handle({ type: 'uninstall', agentId: 'a' });
		expect(control.uninstall).toHaveBeenCalledWith('a');
		expect(card('a').install).toBe('not-installed');
		expect(card('a').busy).toBeUndefined();
	});

	it('shows an uninstall failure on that card only', async () => {
		const { page, card } = setup({ uninstall: async () => { throw new Error('file in use'); } });

		await page.handle({ type: 'uninstall', agentId: 'a' });
		expect(card('a').error).toContain('file in use');
		expect(card('b').error).toBeUndefined();
	});

	it('shows an install failure on that card only', async () => {
		const { page, card } = setup({ install: async () => { throw new Error('no network'); } });

		await page.handle({ type: 'install', agentId: 'a' });
		expect(card('a').error).toContain('no network');
		expect(card('a').install).toBe('not-installed');
		expect(card('b').error).toBeUndefined();
	});

	it('ignores a second install while one is running', async () => {
		let finish: () => void = () => { };
		const install = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
		const { page } = setup({ install });

		const first = page.handle({ type: 'install', agentId: 'a' });
		await page.handle({ type: 'install', agentId: 'a' });
		await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
		await page.handle({ type: 'install', agentId: 'a' });
		finish();
		await first;
		expect(install).toHaveBeenCalledTimes(1);
	});

	it('serializes rapid enable changes so the last choice wins', async () => {
		let finish: () => void = () => { };
		let enabled = true;
		const setEnabled = vi.fn(async (_id: string, value: boolean) => {
			if (!value) { await new Promise<void>(resolve => { finish = resolve; }); }
			enabled = value;
		});
		const { page, card } = setup({ setEnabled, isEnabled: () => enabled });

		const first = page.handle({ type: 'setEnabled', agentId: 'a', enabled: false });
		await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(1));
		const second = page.handle({ type: 'setEnabled', agentId: 'a', enabled: true });
		expect(setEnabled).toHaveBeenCalledTimes(1);
		finish();
		await Promise.all([first, second]);
		expect(enabled).toBe(true);
		expect(card('a').enabled).toBe(true);
	});

	it('discards an older refresh that finishes late', async () => {
		let finish: () => void = () => { };
		let calls = 0;
		const { page, states } = setup({
			isSignedIn: async () => {
				if (++calls === 1) { await new Promise<void>(resolve => { finish = resolve; }); }
				return true;
			},
		});

		const first = page.handle({ type: 'ready' });
		await vi.waitFor(() => expect(calls).toBe(1));
		await page.handle({ type: 'ready' });
		finish();
		await first;
		expect(states).toHaveLength(1);
	});

	it('puts the stored sign-in notice on the card', async () => {
		const { page, card } = setup({ signInNotice: id => id === 'a' ? 'Sign in once more.' : undefined });
		await page.handle({ type: 'ready' });
		expect(card('a').signInNotice).toBe('Sign in once more.');
		expect(card('b').signInNotice).toBeUndefined();
	});

	it('writes a changed setting through', async () => {
		const { page, control } = setup();

		await page.handle({ type: 'setSetting', agentId: 'a', key: 'level', value: 'high' });
		expect(control.writeSetting).toHaveBeenCalledWith('a', 'level', 'high');
	});

	it('ignores an unknown agent id', async () => {
		const { page, control, states } = setup();

		await page.handle({ type: 'install', agentId: 'nope' });
		await page.handle({ type: 'setSetting', agentId: 'nope', key: 'level', value: 'x' });
		expect(control.install).not.toHaveBeenCalled();
		expect(control.writeSetting).not.toHaveBeenCalled();
		expect(states).toHaveLength(0);
	});

	it('shows a failed sign-in on the card', async () => {
		const { page, card } = setup({ signIn: async () => ({ ok: false, message: 'cancelled' }) });

		await page.handle({ type: 'signIn', agentId: 'a' });
		expect(card('a').error).toBe('cancelled');
	});
});

describe('ControlPage usage refresh', () => {
	const sample: UsageHistoryView = {
		retentionDays: 30, agents: [], workspaces: [], days: [], weeks: [], today: [], empty: true,
	};

	it('redraws when the ledger says a flush landed', async () => {
		let fire: (() => void) | undefined;
		const usage: UsageHistorySurface = {
			view: async () => sample,
			setRetentionDays: async () => { },
			onDidChange: listener => { fire = listener; return () => { }; },
		};
		const { page, states } = setup({}, usage);
		await page.handle({ type: 'ready' });
		const before = states.length;
		fire?.();
		await vi.waitFor(() => expect(states.length).toBeGreaterThan(before));
	});
});

describe('ControlPage accounts', () => {
	function accountAdapter(id: string, extra: Record<string, unknown> = {}): AgentAdapter {
		return {
			id,
			displayName: `Agent ${id}`,
			vendor: id,
			install: { kind: 'npm' },
			auth: [],
			settings: [
				{ key: 'level', type: 'string', label: 'Level', description: '', default: 'low' },
				{ key: 'enabled', type: 'boolean', label: 'Enabled', description: '', default: true },
			],
			...extra,
		} as unknown as AgentAdapter;
	}
	function withAccounts(overrides: Partial<ControlSurface> = {}) {
		const work = accountAdapter('base-work', {
			vendor: 'base · Work',
			accountName: 'Work',
			installId: 'base',
			settings: [{ key: 'enabled', type: 'boolean', label: 'Enabled', description: '', default: true }],
		});
		return setup({
			agents: () => [accountAdapter('base'), work],
			visibleAgents: () => ['base'],
			supportsAccounts: id => id === 'base',
			...overrides,
		});
	}

	it('lists an account after its type, with only its own settings', async () => {
		const { page, last } = withAccounts();
		await page.handle({ type: 'ready' });
		const { agents } = last();
		expect(agents.map(a => a.id)).toEqual(['base', 'base-work']);
		const work = agents[1];
		expect(work.accountOf).toBe('base');
		expect(work.accountName).toBe('Work');
		expect(work.vendor).toMatch(/· Work$/);
		expect(work.removable).toBe(false);
		expect(work.accountsEnabled).toBeUndefined();
		expect(work.settings.map(s => s.key)).toEqual(['enabled']);
		expect(work.settings.every(s => s.perAccount)).toBe(true);
		expect(agents[0].accountsEnabled).toBe(true);
		expect(agents[0].settings.find(s => s.key === 'level')!.perAccount).toBeFalsy();
		expect(agents[0].settings.find(s => s.key === 'enabled')!.perAccount).toBe(true);
	});

	it('runs addAccount and shows a refused name as the card error', async () => {
		const addAccount = vi.fn(async (_id: string, name: string) => { if (name === 'bad') { throw new Error('Name is taken.'); } });
		const { page, card } = withAccounts({ addAccount });
		await page.handle({ type: 'addAccount', agentId: 'base', name: 'bad' });
		expect(addAccount).toHaveBeenCalledWith('base', 'bad');
		expect(card('base').error).toBe('Name is taken.');
		await page.handle({ type: 'addAccount', agentId: 'base', name: 'Work' });
		expect(card('base').error).toBeUndefined();
	});

	it('runs removeAccount and setAccountsEnabled', async () => {
		const removeAccount = vi.fn(async () => { });
		const setAccountsEnabled = vi.fn(async () => { });
		const { page } = withAccounts({ removeAccount, setAccountsEnabled });
		await page.handle({ type: 'removeAccount', agentId: 'base-work' });
		await page.handle({ type: 'setAccountsEnabled', agentId: 'base', enabled: false });
		expect(removeAccount).toHaveBeenCalledWith('base-work');
		expect(setAccountsEnabled).toHaveBeenCalledWith('base', false);
	});

	describe('names and prefixes', () => {
		const home = { id: 'base', name: 'Home', prefix: 'base-home', aliases: ['base'] };
		const work = { id: 'base-abc123', name: 'Work', prefix: 'base-work', aliases: ['base-old'] };
		function named(records = [home, work]) {
			const type = accountAdapter('base');
			return withAccounts({
				agents: () => [namedAdapter(type, () => records.find(record => record.id === 'base')), extraAdapter(type, 'base-abc123', () => records.find(record => record.id === 'base-abc123'))],
				accounts: () => records,
			});
		}

		it('keeps the type name on every card and carries each account\'s name, prefix and old prefixes beside it', async () => {
			const { page, last } = named();
			await page.handle({ type: 'ready' });
			const [primary, extra] = last().agents;
			expect(primary).toMatchObject({ id: 'base', displayName: 'Agent base', accountName: 'Home', prefix: 'base-home', aliases: ['base'] });
			expect(extra).toMatchObject({ id: 'base-abc123', accountOf: 'base', displayName: 'Agent base', accountName: 'Work', prefix: 'base-work', aliases: ['base-old'] });
			const item = attentionOf(last().agents.map(agent => ({ ...agent, signedIn: 'no' as const, install: 'installed' as const, visible: true })));
			expect(item?.text).toBe('Agent base · Home needs you: sign in');
		});

		it('sets a blank name on the default account and leaves it off a type that has none', async () => {
			const { page, last } = named([{ ...home, name: '', prefix: 'base', aliases: [] }, work]);
			await page.handle({ type: 'ready' });
			expect(last().agents[0]).toMatchObject({ displayName: 'Agent base', accountName: '', prefix: 'base', aliases: [] });
			const none = withAccounts({ isAdded: id => id !== 'base', accounts: () => [] });
			await none.page.handle({ type: 'ready' });
			expect(none.card('base').accountName).toBeUndefined();
		});

		it('renames an account by its key and shows a refusal in that card\'s error', async () => {
			const renameAccount = vi.fn(async (_key: string, name: string) => { if (name === 'Home') { throw new Error('Base already has an account named Home.'); } });
			const { page, card } = withAccounts({ renameAccount });
			await page.handle({ type: 'renameAccount', agentId: 'base-work', name: 'Home' });
			expect(renameAccount).toHaveBeenCalledWith('base-work', 'Home');
			expect(card('base-work').error).toBe('Base already has an account named Home.');
			await page.handle({ type: 'renameAccount', agentId: 'base-work', name: 'Team' });
			expect(card('base-work').error).toBeUndefined();
			await page.handle({ type: 'renameAccount', agentId: 'base', name: 'Home' });
			expect(card('base').error).toBe('Base already has an account named Home.');
		});

		it('forgets one old prefix, and shows a refusal in the card\'s error', async () => {
			const removeAccountAlias = vi.fn(async () => { });
			const { page, card } = withAccounts({ removeAccountAlias });
			await page.handle({ type: 'removeAccountAlias', agentId: 'base-work', alias: 'base-old' });
			expect(removeAccountAlias).toHaveBeenCalledWith('base-work', 'base-old');
			const refused = withAccounts({ removeAccountAlias: async () => { throw new Error('Not an account.'); } });
			await refused.page.handle({ type: 'removeAccountAlias', agentId: 'base-work', alias: 'x' });
			expect(refused.card('base-work').error).toBe('Not an account.');
			expect(card('base-work').error).toBeUndefined();
		});
	});

	it('ignores uninstall for an account', async () => {
		const uninstall = vi.fn(async () => true);
		const { page } = withAccounts({ uninstall });
		await page.handle({ type: 'uninstall', agentId: 'base-work' });
		expect(uninstall).not.toHaveBeenCalled();
	});
});
