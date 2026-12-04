/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest';
import type { ScannedApp, ScannedTools } from '../../../src/adapters/native';
import { AgentHostTools } from '../../../src/engine/agentRuns/agentHostTools';
import { catalogueOf } from '../../../src/engine/agentRuns/toolCatalogue';
import type { StateStore } from '../../../src/engine/ports/state';

function memoryState(): StateStore & { values: Map<string, unknown> } {
	const values = new Map<string, unknown>();
	return {
		values,
		get: <T>(key: string) => values.get(key) as T | undefined,
		update: async (key, value) => { values.set(key, value); },
		keys: () => [...values.keys()],
	};
}

const gmail: ScannedApp = { id: 'gmail', name: 'Gmail', tools: 3, names: ['gmail.read', 'gmail.search', 'gmail.send'] };
const drive: ScannedApp = { id: 'drive', name: 'Drive', tools: 2, names: ['drive.list', 'drive.read'] };

const hubGroups = [
	{ id: 'autopilot', label: 'Autopilot', required: true, names: ['task_complete'] },
	{ id: 'sessions', label: 'Sessions', required: false, names: ['create_session', 'list_sessions', 'send_message'] },
];

function toolsOf(options: {
	apps?: () => Promise<ScannedApp[]>;
	/** The tools the agent reports; without it the agent has no tool scan. */
	reported?: () => Promise<ScannedTools>;
	whenIdle?: () => Promise<void>;
	isBusy?: () => boolean;
	accounts?: Array<{ id: string; typeId: string; title: string }>;
} = {}) {
	const state = memoryState();
	const restart = vi.fn(async (_id: string) => undefined);
	const whenIdle = vi.fn(options.whenIdle ?? (async () => undefined));
	const apps = { current: options.apps ?? (async () => []) };
	const reported = { current: options.reported };
	const toolScan = vi.fn(async (_ctx: unknown, _env: Record<string, string>) => reported.current!());
	const tools = new AgentHostTools({
		accounts: () => options.accounts ?? [{ id: 'codex', typeId: 'codex', title: 'Codex' }],
		state,
		launchOf: async () => ({}) as never,
		restart,
		whenIdle,
		isBusy: options.isBusy,
		log: () => undefined,
		hubGroups: () => hubGroups,
		scanAppsOf: typeId => typeId === 'codex' ? () => apps.current() : undefined,
		scanToolsOf: () => reported.current ? toolScan : undefined,
		accountEnvOf: accountId => ({ ACCOUNT: accountId }),
	});
	return { tools, state, restart, whenIdle, apps, reported, toolScan };
}

const claudeAccount = [{ id: 'claude-work', typeId: 'claude', title: 'Claude' }];
const groupOf = (tools: AgentHostTools, id: string) => tools.view().panels[0].groups.find(group => group.id === id);

const imageOff = catalogueOf('codex')!.groups.find(group => group.id === 'image-generation')!.off;

describe('AgentHostTools', () => {
	it('lists one panel per account with its catalogue', () => {
		const { tools } = toolsOf({ accounts: [{ id: 'codex', typeId: 'codex', title: 'Codex · work' }, { id: 'codex-2', typeId: 'codex', title: 'Codex · home' }] });

		const panels = tools.view().panels;

		expect(panels.map(panel => panel.title)).toEqual(['Codex · work', 'Codex · home']);
		expect(panels[0].groups.map(group => group.id)).toEqual(catalogueOf('codex')!.groups.map(group => group.id));
		expect(panels[0].offCount).toBe(0);
	});

	it('switching a group off stores it, merges its fragment and restarts once', async () => {
		const { tools, state, restart } = toolsOf();

		await tools.setGroup('codex', 'image-generation', false);

		expect(tools.toolConfigOf('codex')).toEqual(imageOff);
		expect(state.get('ahp.tools.codex')).toMatchObject({ offGroups: ['image-generation'] });
		await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
		expect(tools.view().panels[0].offCount).toBe(1);

		await tools.setGroup('codex', 'image-generation', true);
		expect(tools.toolConfigOf('codex')).toEqual({});
	});

	it('a flip during a running turn waits for it, and several flips give one restart', async () => {
		let finish!: () => void;
		const { tools, restart } = toolsOf({ whenIdle: () => new Promise<void>(resolve => { finish = resolve; }) });

		const first = tools.setGroup('codex', 'image-generation', false);
		const second = tools.setGroup('codex', 'web-search', false);
		await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
		expect(restart).not.toHaveBeenCalled();
		expect(tools.toolConfigOf('codex')).toMatchObject({ web_search: 'disabled' });

		await Promise.all([first, second]);
		finish();

		await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
		expect(restart).toHaveBeenCalledWith('codex');
	});

	it('setGroup resolves while the turn is still running', async () => {
		const { tools, restart, state } = toolsOf({ whenIdle: () => new Promise<void>(() => undefined) });
		const changed = vi.fn();
		tools.onDidChange(changed);

		await tools.setGroup('codex', 'image-generation', false);

		expect(state.get('ahp.tools.codex')).toMatchObject({ offGroups: ['image-generation'] });
		expect(changed).toHaveBeenCalled();
		expect(restart).not.toHaveBeenCalled();
	});

	it('a failed restart is logged, not thrown', async () => {
		const log = vi.fn();
		const state = memoryState();
		const tools = new AgentHostTools({
			accounts: () => [{ id: 'codex', typeId: 'codex', title: 'Codex' }],
			state,
			launchOf: async () => undefined,
			restart: async () => { throw new Error('boom'); },
			whenIdle: async () => undefined,
			log,
		});

		await tools.setGroup('codex', 'image-generation', false);

		await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'), 'warn'));
	});

	it('starts no scan for an account whose agent is not installed', async () => {
		const scanner = vi.fn(async () => [gmail]);
		const tools = new AgentHostTools({
			accounts: () => [{ id: 'codex', typeId: 'codex', title: 'Codex' }],
			state: memoryState(),
			launchOf: async () => undefined,
			restart: async () => undefined,
			whenIdle: async () => undefined,
			log: () => undefined,
			scanAppsOf: () => scanner,
			scanToolsOf: () => undefined,
		});

		await tools.scan();

		expect(scanner).not.toHaveBeenCalled();
		expect(tools.view().panels[0].scanning).toBe(false);
	});

	it('dispose cancels a running scan', async () => {
		let seen: AbortSignal | undefined;
		const tools = new AgentHostTools({
			accounts: () => [{ id: 'codex', typeId: 'codex', title: 'Codex' }],
			state: memoryState(),
			launchOf: async () => ({}) as never,
			restart: async () => undefined,
			whenIdle: async () => undefined,
			log: () => undefined,
			scanAppsOf: () => (_ctx, _timeout, signal) => new Promise<ScannedApp[]>((_resolve, reject) => {
				seen = signal;
				signal?.addEventListener('abort', () => reject(new Error('cancelled')));
			}),
			scanToolsOf: () => undefined,
		});
		const scanning = tools.scan();
		await vi.waitFor(() => expect(seen).toBeDefined());

		tools.dispose();

		await scanning;
		expect(seen?.aborted).toBe(true);
		expect(tools.view().panels[0].scanning).toBe(false);
	});

	it('names the app group by the catalogue when a scan failed before finding any app', async () => {
		const { tools } = toolsOf({ apps: async () => { throw new Error('timed out'); } });

		await tools.scan();

		expect(tools.view().panels[0].apps).toEqual({ label: catalogueOf('codex')!.apps!.label, items: [] });
	});

	it('a turn that starts right after the first idle still finishes before the single restart', async () => {
		let busy = false;
		let waits = 0;
		const { tools, restart, whenIdle } = toolsOf({
			isBusy: () => busy,
			whenIdle: async () => {
				waits++;
				if (waits === 1) {
					busy = true;
					setTimeout(() => { busy = false; }, 0);
				} else {
					await new Promise(resolve => setTimeout(resolve, 5));
				}
			},
		});

		await tools.setGroup('codex', 'image-generation', false);

		await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
		expect(whenIdle).toHaveBeenCalledTimes(2);
		expect(busy).toBe(false);
	});

	it('an app that is off can be switched on though a scan no longer lists it', async () => {
		const { tools, apps, restart } = toolsOf({ apps: async () => [gmail] });
		await tools.scan();
		await tools.setApp('codex', 'gmail', false);
		apps.current = async () => [];
		await tools.scan();
		restart.mockClear();

		await tools.setApp('codex', 'drive', false);
		expect(restart).not.toHaveBeenCalled();
		await tools.setApp('codex', 'gmail', true);

		expect(tools.toolConfigOf('codex')).toEqual({});
		await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
	});

	it('required and read-only groups, and unknown ids, can\'t be switched off', async () => {
		const { tools, restart } = toolsOf();

		await tools.setGroup('codex', 'shell', false);
		await tools.setGroup('codex', 'nope', false);

		expect(tools.toolConfigOf('codex')).toEqual({});
		expect(tools.view().panels[0].groups.find(group => group.id === 'shell')?.on).toBe(true);
		expect(restart).not.toHaveBeenCalled();

		const google = toolsOf({ accounts: [{ id: 'google', typeId: 'google', title: 'Google' }] });
		await google.tools.setGroup('google', 'files', false);
		expect(google.tools.toolConfigOf('google')).toEqual({});
		expect(google.restart).not.toHaveBeenCalled();
	});

	it('the first scan is the baseline; a later new app is new, and switching an app off applies', async () => {
		const { tools, apps, restart } = toolsOf({ apps: async () => [gmail] });
		await tools.scan();
		expect(tools.newApps()).toEqual([]);
		expect(tools.view().panels[0].apps?.items).toEqual([{ id: 'gmail', name: 'Gmail', tools: 3, names: gmail.names, on: true, isNew: false }]);

		apps.current = async () => [gmail, drive];
		await tools.scan('codex');

		expect(tools.newApps()).toEqual([{ accountId: 'codex', title: 'Codex', names: ['Drive'] }]);
		const panel = tools.view().panels[0];
		expect(panel.apps?.items.find(item => item.id === 'drive')?.isNew).toBe(true);
		const hubNames = hubGroups.reduce((count, group) => count + group.names.length, 0);
		expect(panel.total).toBe(catalogueOf('codex')!.groups.reduce((count, group) => count + group.names.length, 0) + hubNames + 5);

		await tools.setApp('codex', 'drive', false);
		expect(tools.toolConfigOf('codex')).toEqual(expect.objectContaining({ apps: expect.anything() }));
		expect(tools.view().panels[0].offCount).toBe(2);
		await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
	});

	it('an empty scan sets no baseline, so apps found after a sign-in are not all new', async () => {
		const { tools, apps, state } = toolsOf({ apps: async () => [] });

		await tools.scan();
		expect(state.get('ahp.tools.codex')).toBeUndefined();
		expect(tools.view().panels[0].apps?.items).toEqual([]);

		apps.current = async () => [gmail, drive];
		await tools.scan();

		expect(tools.newApps()).toEqual([]);
	});

	it('markSeen clears new apps', async () => {
		const { tools, apps } = toolsOf({ apps: async () => [gmail] });
		await tools.scan();
		apps.current = async () => [gmail, drive];
		await tools.scan();
		const changed = vi.fn();
		tools.onDidChange(changed);

		await tools.markSeen();

		expect(tools.newApps()).toEqual([]);
		expect(changed).toHaveBeenCalled();
	});

	it('a failed scan keeps the last result and shows its reason', async () => {
		const { tools, apps } = toolsOf({ apps: async () => [gmail] });
		await tools.scan();
		apps.current = async () => { throw new Error('timed out'); };

		await tools.scan();

		const panel = tools.view().panels[0];
		expect(panel.scanError).toBe('timed out');
		expect(panel.apps?.items.map(item => item.id)).toEqual(['gmail']);
		expect(panel.scanning).toBe(false);
	});

	it('lists an account whose agent has no catalogue, with only the hub groups', () => {
		const { tools } = toolsOf({ accounts: [{ id: 'acc', typeId: 'nocat', title: 'Nocat' }] });

		const panels = tools.view().panels;

		expect(panels).toHaveLength(1);
		expect(panels[0].groups).toEqual([]);
		expect(panels[0].apps).toBeUndefined();
		expect(panels[0].hubGroups).toEqual([
			{ id: 'autopilot', label: 'Autopilot', names: ['task_complete'], state: 'required', on: true },
			{ id: 'sessions', label: 'Sessions', names: ['create_session', 'list_sessions', 'send_message'], state: 'switchable', on: true },
		]);
		expect(tools.toolConfigOf('acc')).toEqual({});
	});

	it('switches a hub group off without restarting', async () => {
		const { tools, state, restart } = toolsOf({ accounts: [{ id: 'acc', typeId: 'nocat', title: 'Nocat' }] });
		const changed = vi.fn();
		tools.onDidChange(changed);

		await tools.setHubGroup('acc', 'sessions', false);

		expect(state.get('ahp.tools.acc')).toMatchObject({ offHubGroups: ['sessions'] });
		expect(tools.hubGroupsOff('acc')).toEqual(['sessions']);
		expect(changed).toHaveBeenCalled();
		expect(tools.view().panels[0].hubGroups.find(group => group.id === 'sessions')?.on).toBe(false);
		expect(tools.view().panels[0].offCount).toBe(3);
		await new Promise(resolve => setTimeout(resolve, 5));
		expect(restart).not.toHaveBeenCalled();

		await tools.setHubGroup('acc', 'sessions', true);
		expect(tools.hubGroupsOff('acc')).toEqual([]);
	});

	it('ignores switching a required or unknown hub group', async () => {
		const { tools, state } = toolsOf();

		await tools.setHubGroup('codex', 'autopilot', false);
		await tools.setHubGroup('codex', 'nope', false);

		expect(state.get('ahp.tools.codex')).toBeUndefined();
		expect(tools.hubGroupsOff('codex')).toEqual([]);
	});

	it('keeps offGroups and offApps when a hub group changes', async () => {
		const { tools, state } = toolsOf({ apps: async () => [gmail] });
		await tools.scan();
		await tools.setGroup('codex', 'image-generation', false);
		await tools.setApp('codex', 'gmail', false);

		await tools.setHubGroup('codex', 'sessions', false);

		expect(state.get('ahp.tools.codex')).toMatchObject({ offGroups: ['image-generation'], offApps: ['gmail'], offHubGroups: ['sessions'] });
		await tools.setGroup('codex', 'web-search', false);
		expect(tools.hubGroupsOff('codex')).toEqual(['sessions']);
	});

	it('draws again when the hub groups change', () => {
		const listeners: Array<() => void> = [];
		const tools = new AgentHostTools({
			accounts: () => [], state: memoryState(), launchOf: async () => undefined, restart: async () => undefined,
			whenIdle: async () => undefined, log: () => undefined,
			onHubGroupsChange: listener => { listeners.push(listener); return () => undefined; },
		});
		const changed = vi.fn();
		tools.onDidChange(changed);

		listeners.forEach(listener => listener());

		expect(changed).toHaveBeenCalledTimes(1);
	});

	it('sorts the tools the agent reports into its groups, and the rest into Other', async () => {
		const { tools } = toolsOf({ accounts: claudeAccount, reported: async () => ({ names: ['Bash', 'Read', 'WebSearch', 'Skill', 'ToolSearch'], servers: [] }) });

		await tools.scan();

		expect(groupOf(tools, 'shell')?.names).toEqual(['Bash', 'Read']);
		expect(groupOf(tools, 'web')?.names).toEqual(['WebSearch']);
		expect(groupOf(tools, 'other')).toEqual({ id: 'other', label: 'Other', names: ['Skill', 'ToolSearch'], state: 'readOnly', on: true });
		expect(tools.view().panels[0].scans).toBe(true);
		expect(tools.view().panels[0].toolsFoundAt).toBeTypeOf('number');
	});

	it('a group none of whose tools the agent reports keeps its hand-written names', async () => {
		const { tools } = toolsOf({ accounts: claudeAccount, reported: async () => ({ names: ['Bash'], servers: [] }) });
		const written = catalogueOf('claude')!.groups.find(group => group.id === 'plan')!.names;

		expect(groupOf(tools, 'plan')?.names).toEqual(written);
		await tools.scan();

		expect(groupOf(tools, 'plan')?.names).toEqual(written);
		expect(groupOf(tools, 'other')).toBeUndefined();
	});

	it('a hand-written name ending in .* takes every reported name it starts', async () => {
		const { tools } = toolsOf({ reported: async () => ({ names: ['exec_command', 'collaboration.spawn_agent', 'collaboration.wait_agent', 'functions.exec'], servers: [] }) });

		await tools.scan();

		expect(groupOf(tools, 'subagents')?.names).toEqual(['collaboration.spawn_agent', 'collaboration.wait_agent', 'functions.exec']);
		expect(groupOf(tools, 'shell')?.names).toEqual(['exec_command']);
	});

	it('each MCP server of the agent\'s own is a read-only group, counted in the total', async () => {
		const { tools } = toolsOf({ accounts: claudeAccount, reported: async () => ({ names: ['Bash'], servers: [{ name: 'claude.ai Claude Docs', tools: ['query', 'read'] }] }) });
		await tools.scan();
		const before = tools.view().panels[0].total!;

		expect(groupOf(tools, 'mcp:claude.ai Claude Docs')).toEqual({ id: 'mcp:claude.ai Claude Docs', label: 'claude.ai Claude Docs', names: ['query', 'read'], state: 'readOnly', on: true });
		expect(tools.view().panels[0].groups.at(-1)?.id).toBe('mcp:claude.ai Claude Docs');
		expect(before).toBe(tools.view().panels[0].groups.reduce((sum, group) => sum + group.names.length, 0) + tools.view().panels[0].hubGroups.reduce((sum, group) => sum + group.names.length, 0));
	});

	it('runs the tool scan with the account\'s environment, and again on Look again', async () => {
		const { tools, toolScan } = toolsOf({ accounts: claudeAccount, reported: async () => ({ names: ['Bash'], servers: [] }) });

		await tools.scan();
		await tools.scan('claude-work');

		expect(toolScan).toHaveBeenCalledTimes(2);
		expect(toolScan.mock.calls[0][1]).toEqual({ ACCOUNT: 'claude-work' });
	});

	it('a failed tool scan keeps the last names and shows its reason', async () => {
		const { tools, reported } = toolsOf({ accounts: claudeAccount, reported: async () => ({ names: ['Bash', 'Skill'], servers: [] }) });
		await tools.scan();
		reported.current = async () => { throw new Error('Claude did not list its tools.'); };

		await tools.scan();

		const panel = tools.view().panels[0];
		expect(panel.toolsError).toBe('Claude did not list its tools.');
		expect(panel.scanError).toBeUndefined();
		expect(groupOf(tools, 'other')?.names).toEqual(['Skill']);
		expect(panel.listing).toBe(false);
	});

	it('a running tool scan is listing, not looking for apps', async () => {
		let finish: (tools: ScannedTools) => void = () => undefined;
		const { tools } = toolsOf({ accounts: claudeAccount, reported: () => new Promise<ScannedTools>(resolve => { finish = resolve; }) });

		const scanning = tools.scan();
		await vi.waitFor(() => expect(tools.view().panels[0].listing).toBe(true));
		expect(tools.view().panels[0].scanning).toBe(false);
		finish({ names: ['Bash'], servers: [] });
		await scanning;

		expect(tools.view().panels[0].listing).toBe(false);
	});

	it('an app carries the names of its tools', async () => {
		const { tools } = toolsOf({ apps: async () => [gmail] });

		await tools.scan();

		expect(tools.view().panels[0].apps?.items[0].names).toEqual(['gmail.read', 'gmail.search', 'gmail.send']);
	});

	it('skips an account whose agent has no app scan', async () => {
		const { tools } = toolsOf({ accounts: [{ id: 'claude', typeId: 'claude', title: 'Claude' }] });

		await tools.scan();

		expect(tools.view().panels[0].scans).toBe(false);
		expect(tools.view().panels[0].scanning).toBe(false);
	});
});
