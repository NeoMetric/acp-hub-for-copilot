/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from '../../../src/adapters/claude';
import type { AgentAdapter, LaunchContext } from '../../../src/core/adapter';
import { AdapterNotInstalledError, type AgentClientDeps } from '../../../src/engine/acp/agentClient';
import type { AgentApi } from '../../../src/engine/agentRuns/agentApi';
import { NativeAgents } from '../../../src/engine/agentRuns/nativeAgents';

const adapters: Record<string, AgentAdapter> = {
	claude: { id: 'claude', displayName: 'Claude', vendor: 'anthropic', defaultSessionMode: 'bypass' } as unknown as AgentAdapter,
	google: { id: 'google', displayName: 'Google', vendor: 'google' } as unknown as AgentAdapter,
};

interface Created {
	readonly adapter: AgentAdapter;
	readonly ctx: LaunchContext;
	readonly deps: AgentClientDeps;
	readonly dispose: ReturnType<typeof vi.fn>;
	/** Fires the client's change event. */
	readonly change: (kind: string) => void;
}

let storage: string;

beforeEach(() => {
	storage = fs.mkdtempSync(path.join(os.tmpdir(), 'native-agents-'));
});

afterEach(() => {
	vi.useRealTimers();
	fs.rmSync(storage, { recursive: true, force: true });
});

function setup(options: { launch?: boolean; idleMs?: number; enabled?: () => boolean; resolve?: () => Promise<void> } = {}) {
	const created: Created[] = [];
	const settings = { effort: 'high' };
	const agents = new NativeAgents({
		adapterOf: id => adapters[id],
		isEnabled: () => options.enabled?.() ?? true,
		resolveLaunch: async () => {
			await options.resolve?.();
			return options.launch === false ? undefined : { storageDir: storage, workspaceFolder: 'elsewhere', settings } as unknown as LaunchContext;
		},
		log: () => undefined,
		idleMs: options.idleMs,
		createClient: (adapter, ctx, deps) => {
			const dispose = vi.fn();
			const listeners: Array<(kind: string) => void> = [];
			created.push({ adapter, ctx, deps, dispose, change: kind => listeners.forEach(listener => listener(kind)) });
			return { dispose, isRunning: true, onDidChange: (listener: (kind: string) => void) => { listeners.push(listener); return { dispose() { } }; } } as unknown as AgentApi;
		},
	});
	return { agents, created, settings };
}

describe('NativeAgents', () => {

	it('knows every known agent, and returns the same object each time', () => {
		const { agents } = setup();
		expect(agents.agentOf('google')).toBeDefined();
		expect(agents.agentOf('nope')).toBeUndefined();
		expect(agents.agentOf('claude')).toBeDefined();
		expect(agents.agentOf('claude')).toBe(agents.agentOf('claude'));
	});

	it('launches with the account\'s current tool config', () => {
		let fragment: Record<string, unknown> = { disallowedTools: ['A'] };
		const agents = new NativeAgents({
			adapterOf: id => (id === 'claude' ? claudeAdapter : undefined),
			isEnabled: () => true,
			resolveLaunch: async () => undefined,
			toolConfigOf: id => (id === 'claude' ? fragment : {}),
			log: () => undefined,
		});
		const params = () => (agents.agentOf('claude')!.adapter.sessionParams?.({ settings: {} } as never) as { _meta: { claudeCode: { options: Record<string, unknown> } } })._meta.claudeCode.options.disallowedTools;
		expect(params()).toEqual(['A']);
		fragment = { disallowedTools: ['B'] };
		expect(params()).toEqual(['B']);
	});

	it('rejects when the agent is not installed', async () => {
		const { agents } = setup({ launch: false });
		await expect(agents.agentOf('claude')!.client()).rejects.toBeInstanceOf(AdapterNotInstalledError);
	});

	it('creates one client in its own folders', async () => {
		const { agents, created, settings } = setup();
		const agent = agents.agentOf('claude')!;
		const [a, b] = await Promise.all([agent.client(), agent.client()]);
		expect(a).toBe(b);
		expect(created).toHaveLength(1);
		expect(created[0].adapter.defaultSessionMode).toBeUndefined();
		expect(created[0].adapter).toBe(agent.adapter);
		const workspace = path.join(storage, 'ahp', 'workspace');
		expect(created[0].ctx.workspaceFolder).toBe(workspace);
		expect(created[0].ctx.storageDir).toBe(storage);
		expect(fs.existsSync(workspace)).toBe(true);
		expect(created[0].deps.storageDir).toBe(path.join(storage, 'ahp'));
		expect(agent.settings).toBe(settings);
	});

	it('stops an unused process after the idle limit and starts a new one afterwards', async () => {
		vi.useFakeTimers();
		const { agents, created } = setup({ idleMs: 50 });
		const agent = agents.agentOf('claude')!;
		await agent.client();
		const release = agent.retain();
		release();
		await vi.advanceTimersByTimeAsync(50);
		expect(created[0].dispose).toHaveBeenCalledTimes(1);
		await agent.client();
		expect(created).toHaveLength(2);
	});

	it('keeps the process while a turn holds it, however long it runs', async () => {
		vi.useFakeTimers();
		const { agents, created } = setup({ idleMs: 50 });
		const agent = agents.agentOf('claude')!;
		await agent.client();
		const release = agent.retain();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(created[0].dispose).not.toHaveBeenCalled();
		release();
		await vi.advanceTimersByTimeAsync(50);
		expect(created[0].dispose).toHaveBeenCalledTimes(1);
	});

	it('follows isEnabled at each read', () => {
		let on = true;
		const { agents } = setup({ enabled: () => on });
		const agent = agents.agentOf('claude')!;
		expect(agent.enabled).toBe(true);
		on = false;
		expect(agent.enabled).toBe(false);
	});

	it('disposes every client on dispose', async () => {
		const { agents, created } = setup();
		await agents.agentOf('claude')!.client();
		await agents.dispose();
		expect(created[0].dispose).toHaveBeenCalledTimes(1);
	});

	it('forgets an agent: stops its process and builds the next one from the current adapter', async () => {
		const { agents, created } = setup();
		const old = agents.agentOf('claude')!;
		await old.client();
		const replacement = { ...adapters.claude, displayName: 'Claude 2' } as AgentAdapter;
		adapters.claude = replacement;
		try {
			await agents.forget('claude');
			expect(created[0].dispose).toHaveBeenCalledTimes(1);
			const fresh = agents.agentOf('claude')!;
			expect(fresh).not.toBe(old);
			expect(fresh.adapter.displayName).toBe('Claude 2');
			await expect(old.client()).rejects.toThrow();
		} finally {
			adapters.claude = { id: 'claude', displayName: 'Claude', vendor: 'anthropic', defaultSessionMode: 'bypass' } as unknown as AgentAdapter;
		}
	});

	it('restarts the running process and keeps the same client', async () => {
		const { agents, created } = setup();
		const agent = agents.agentOf('claude')!;
		const client = await agent.client();
		const restart = vi.fn(async () => { created[0].change('restarted'); });
		(client as unknown as { restart: typeof restart }).restart = restart;
		await agents.restart('claude');
		expect(restart).toHaveBeenCalledTimes(1);
		expect(created[0].dispose).not.toHaveBeenCalled();
		expect(await agent.client()).toBe(client);
		expect(created).toHaveLength(1);
	});

	it('restarts nothing, and starts nothing, when no process runs', async () => {
		const { agents, created } = setup();
		await agents.restart('claude');
		agents.agentOf('claude');
		await agents.restart('claude');
		await agents.restart('nope');
		expect(created).toHaveLength(0);
	});

	it('starts a new process after the client reports that it exited', async () => {
		const { agents, created } = setup();
		const agent = agents.agentOf('claude')!;
		const first = await agent.client();
		created[0].change('exited');
		expect(created[0].dispose).toHaveBeenCalledTimes(1);
		const second = await agent.client();
		expect(second).not.toBe(first);
		expect(created).toHaveLength(2);
	});

	it('keeps the client when it only restarted', async () => {
		const { agents, created } = setup();
		const agent = agents.agentOf('claude')!;
		const first = await agent.client();
		created[0].change('restarted');
		expect(created[0].dispose).not.toHaveBeenCalled();
		expect(await agent.client()).toBe(first);
		expect(created).toHaveLength(1);
	});

	it('counts a release once however often it is called', async () => {
		vi.useFakeTimers();
		const { agents, created } = setup({ idleMs: 50 });
		const agent = agents.agentOf('claude')!;
		await agent.client();
		const first = agent.retain();
		const second = agent.retain();
		first();
		first();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(created[0].dispose).not.toHaveBeenCalled();
		second();
		await vi.advanceTimersByTimeAsync(50);
		expect(created[0].dispose).toHaveBeenCalledTimes(1);
	});

	it('starts no process when disposed while the launch is being resolved', async () => {
		let open!: () => void;
		const gate = new Promise<void>(resolve => { open = resolve; });
		const { agents, created } = setup({ resolve: () => gate });
		const pending = agents.agentOf('claude')!.client();
		const rejected = expect(pending).rejects.toThrow();
		await agents.dispose();
		open();
		await rejected;
		expect(created).toHaveLength(0);
	});

	it('refuses to start a process after dispose', async () => {
		const { agents, created } = setup();
		const agent = agents.agentOf('claude')!;
		await agents.dispose();
		await expect(agent.client()).rejects.toThrow();
		expect(created).toHaveLength(0);
	});
});
