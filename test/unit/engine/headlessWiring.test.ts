/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHeadlessComposition, type HeadlessGateways } from '../../../src/composition/headless';
import type { AgentAdapter } from '../../../src/core/adapter';
import { accountAdapter } from '../../../src/core/accounts';
import type { ChatRequest } from '../../../src/engine/model/chat';
import type { ControlState } from '../../../src/ui/messages';
import { ControlPage } from '../../../src/ui/controlPage';

const MOCK_AGENT = path.resolve(__dirname, '..', '..', 'fixtures', 'mock-acp-agent.cjs');

/** The mock ACP agent, which streams "hello" and ends its turn with the token counts of a model call. */
function mockAdapter(mode = 'normal', usage?: AgentAdapter['usage']): AgentAdapter {
	return {
		id: 'mock',
		displayName: 'Mock',
		vendor: 'acphub-mock',
		install: { kind: 'existing-cli', command: 'node' },
		findCommandOverride: () => MOCK_AGENT,
		launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: { MOCK_ACP_MODE: mode } }),
		auth: [],
		settings: [],
		modelPolicy: {} as AgentAdapter['modelPolicy'],
		usage,
	};
}

const cleanups: Array<() => Promise<void>> = [];

/** The gateway as the server builds it, over the mock agent, whose account was added, and a store of its own. */
function gateway(mode = 'normal', usage?: AgentAdapter['usage']): HeadlessGateways {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-wiring-'));
	fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { agentAccounts: { mock: [{ id: 'mock', name: '', prefix: 'mock', aliases: [] }] } } }));
	const composition = createHeadlessComposition({
		root,
		log: () => undefined,
		adapters: [mockAdapter(mode, usage)],
		bridge: {
			registerSession: () => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }),
			updateTools: () => undefined,
			unregisterSession: () => undefined,
		},
	});
	cleanups.push(async () => {
		await composition.close();
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	return composition;
}

/** A gateway over an agent that can run as several accounts, with `config.json` already holding `acpHub`. */
function accountGateway(acpHub: Record<string, unknown>, platform: NodeJS.Platform, log: (message: string, level?: string) => void = () => undefined): HeadlessGateways {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-wiring-'));
	fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub }));
	const composition = createHeadlessComposition({
		root,
		log,
		platform,
		adapters: [{ ...mockAdapter(), accounts: { environment: dir => ({ MOCK_HOME: path.join(dir, 'home') }), inheritedCredentials: [] } }],
		bridge: {
			registerSession: () => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }),
			updateTools: () => undefined,
			unregisterSession: () => undefined,
		},
	});
	cleanups.push(async () => {
		await composition.close();
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	return composition;
}

const WORK = { agentAccounts: { mock: [{ id: 'mock-work', name: 'Work', prefix: 'mock-work', aliases: [] }] } };

function request(chatId: string, text = 'hi'): ChatRequest {
	return { chatId, cwd: process.cwd(), messages: [{ role: 'user', parts: [{ type: 'text', text }] }], tools: [], model: 'mock-model' };
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
	vi.restoreAllMocks();
});

describe('headless composition wiring', () => {
	it('builds a service for each stored account', () => {
		const composition = accountGateway(WORK, 'win32');

		expect(composition.adapters.map(a => a.id)).toEqual(['mock', 'mock-work']);
		expect(composition.serviceOf('mock-work')).toBeDefined();
	});

	it('launches every account from its own folder under accounts', async () => {
		const seen: string[] = [];
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-wiring-'));
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { agentAccounts: { mock: [{ id: 'mock', name: '', prefix: 'mock', aliases: [] }, ...WORK.agentAccounts.mock] } } }));
		const base = mockAdapter();
		const composition = createHeadlessComposition({
			root,
			log: () => undefined,
			platform: 'win32',
			adapters: [{
				...base,
				launch: ctx => { seen.push(ctx.storageDir); return base.launch(ctx); },
				accounts: { environment: () => ({}), inheritedCredentials: [] },
			}],
			bridge: {
				registerSession: () => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }),
				updateTools: () => undefined,
				unregisterSession: () => undefined,
			},
		});
		cleanups.push(async () => {
			await composition.close();
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		});

		await composition.serviceOf('mock')!.respond(request('chat-default'), () => undefined, new AbortController().signal);
		await composition.serviceOf('mock-work')!.respond(request('chat-work'), () => undefined, new AbortController().signal);

		expect(seen).toContain(path.join(root, 'accounts', 'mock'));
		expect(seen).toContain(path.join(root, 'accounts', 'mock-work'));
		expect(seen.some(dir => dir.startsWith(path.join(root, 'agents')))).toBe(false);
	});

	it('starts AHP agents with no settings, while chat completions keeps reading them', async () => {
		const seen: Array<Record<string, unknown>> = [];
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-wiring-'));
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: {
			agentAccounts: { mock: [{ id: 'mock', name: '', prefix: 'mock', aliases: [] }] },
			agents: { mock: { probe: true } },
		} }));
		const base = mockAdapter();
		const composition = createHeadlessComposition({
			root,
			log: () => undefined,
			adapters: [{
				...base,
				settings: [{ key: 'probe', label: 'Probe', description: '', type: 'boolean', default: false }],
				launch: ctx => { seen.push({ ...ctx.settings }); return base.launch(ctx); },
			}],
			bridge: {
				registerSession: () => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }),
				updateTools: () => undefined,
				unregisterSession: () => undefined,
			},
		});
		cleanups.push(async () => {
			await composition.close();
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		});

		await composition.serviceOf('mock')!.respond(request('chat-settings'), () => undefined, new AbortController().signal);
		expect(seen[0]).toMatchObject({ probe: true });

		const native = composition.nativeAgents.agentOf('mock')!;
		await native.client();
		expect(native.settings).toEqual({});
	});

	it('lists the prefixes of accounts that are not serving, and of the providers', () => {
		const composition = accountGateway({
			agentAccounts: { mock: [
				{ id: 'mock', name: '', prefix: 'mock', aliases: [] },
				{ id: 'mock-work', name: 'Work', prefix: 'mock-work', aliases: ['mock-old'] },
			] },
			agents: { mock: { enabled: false } },
			providerAccounts: [{ id: 'opencode-k1', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] }],
		}, 'linux');

		expect(composition.adapters.map(a => a.id)).toEqual(['mock']);
		const owners = composition.prefixOwners();
		expect(owners.find(owner => owner.key === 'mock')).toMatchObject({ kind: 'agent', group: 'mock', base: 'mock', prefix: 'mock', displayName: 'Mock' });
		expect(owners.find(owner => owner.key === 'mock-work')).toMatchObject({ kind: 'agent', group: 'mock', name: 'Work', displayName: 'Mock · Work', prefix: 'mock-work', aliases: ['mock-old'] });
		expect(owners.find(owner => owner.key === 'opencode-k1')).toMatchObject({ kind: 'provider', prefix: 'opencode' });
		expect(composition.prefixOf('mock-work')).toBe('mock-work');
		expect(composition.prefixOf('opencode-k1')).toBe('opencode');
		expect(composition.prefixOf('nobody')).toBe('nobody');
		expect(composition.reservedBases().has('mock')).toBe(true);
		expect(composition.reservedBases().has('opencode')).toBe(true);
	});

	it('ignores stored accounts off Windows', () => {
		const logs: string[] = [];
		const composition = accountGateway(WORK, 'linux', (message, level) => { if (level === 'warn') { logs.push(message); } });

		expect(composition.adapters.map(a => a.id)).toEqual(['mock']);
		expect(logs).toHaveLength(1);
	});

	it('skips account records it cannot use', () => {
		const warnings: string[] = [];
		const composition = accountGateway({
			agentAccounts: { mock: [{ id: 'mock/x', name: 'X', prefix: 'mock-x', aliases: [] }, { id: 'mock-y' }, { id: 'mock-work', name: 'Work', prefix: 'mock-work', aliases: [] }, { id: 'mock-work', name: 'Again', prefix: 'mock-again', aliases: [] }] },
		}, 'win32', (message, level) => { if (level === 'warn') { warnings.push(message); } });

		expect(composition.adapters.map(a => a.id)).toEqual(['mock', 'mock-work']);
		expect(warnings.length).toBeGreaterThan(0);
	});

	it('enables an account only when its type is on', () => {
		const composition = accountGateway({ ...WORK, agents: { mock: { accountsEnabled: false } } }, 'win32');

		expect(composition.serviceOf('mock-work')!.enabled).toBe(false);
	});

	it('adds and removes an account service at runtime in the same list', async () => {
		const composition = accountGateway({}, 'win32');
		const list = composition.adapters;
		const added = accountAdapter(list[0], 'mock-late', () => ({ id: 'mock-late', name: 'Late', prefix: 'mock-late', aliases: [] }));

		composition.addAccountAdapter(added);
		expect(composition.adapters).toBe(list);
		expect(list.map(a => a.id)).toEqual(['mock', 'mock-late']);
		expect(composition.serviceOf('mock-late')).toBeDefined();

		await composition.removeAccountAdapter('mock-late');
		expect(list.map(a => a.id)).toEqual(['mock']);
		expect(composition.serviceOf('mock-late')).toBeUndefined();
	});

	it('drops the AHP agent of a removed account, so one re-added under the same id gets its own adapter', async () => {
		const composition = accountGateway({}, 'win32');
		const base = { ...composition.adapters[0], id: 'claude' };
		const record = (name: string) => () => ({ id: 'claude-late', name, prefix: 'claude-late', aliases: [] });

		composition.addAccountAdapter(accountAdapter(base, 'claude-late', record('First')));
		const first = composition.nativeAgents.agentOf('claude-late');
		expect(first?.adapter.displayName).toContain('First');

		await composition.removeAccountAdapter('claude-late');
		expect(composition.nativeAgents.agentOf('claude-late')).toBeUndefined();

		composition.addAccountAdapter(accountAdapter(base, 'claude-late', record('Second')));
		const second = composition.nativeAgents.agentOf('claude-late');
		expect(second).not.toBe(first);
		expect(second?.adapter.displayName).toContain('Second');
	});

	it('restarts the AHP process when the control page restarts an agent, and leaves it running on a refresh', async () => {
		const composition = gateway();
		const restart = vi.spyOn(composition.nativeAgents, 'restart').mockResolvedValue();

		await composition.control.setEnabled('mock', false);
		expect(restart).not.toHaveBeenCalled();

		await composition.control.uninstall('mock').catch(() => undefined);
		expect(restart).toHaveBeenCalledWith('mock');
	});

	it('records a finished turn in the usage the page shows', async () => {
		const composition = gateway();

		await composition.serviceOf('mock')!.respond(request('chat-usage'), () => undefined, new AbortController().signal);

		const windows = composition.control.usage('mock').extraWindows.map(window => window.label);
		expect(windows).toContain('Cumulative cache hit rate');
		expect(composition.usage.get('mock').extraWindows).toEqual(composition.control.usage('mock').extraWindows);
	});

	it('records the tokens of a finished turn in the usage history', async () => {
		const composition = gateway();

		await composition.serviceOf('mock')!.respond(request('chat-ledger'), () => undefined, new AbortController().signal);

		const view = await composition.usageHistory.view();
		expect(view.empty).toBe(false);
		expect(view.days).toHaveLength(1);
		expect(view.days[0]?.v.some(tokens => tokens > 0)).toBe(true);
	});

	it('reports an agent that has not run as idle and starts no process', async () => {
		const read = vi.fn(async () => ({ windows: [{ label: '5h', usedPercent: 10 }] }));
		const composition = gateway('normal', { read });

		expect(composition.planUsage.read()).toEqual([{ account: 'mock', name: 'Mock', kind: 'agent', status: 'idle', windows: [] }]);
		await new Promise(resolve => setTimeout(resolve, 50));

		expect(read).not.toHaveBeenCalled();
		expect(composition.serviceOf('mock')?.isRunning).toBe(false);
	});

	it("refreshes a running agent's stale reading", async () => {
		const composition = gateway('normal', { read: async () => ({ windows: [{ label: '5h', usedPercent: 10 }] }) });

		await composition.serviceOf('mock')!.respond(request('chat-plan'), () => undefined, new AbortController().signal);

		await vi.waitFor(() => expect(composition.planUsage.read()[0]).toMatchObject({ account: 'mock', status: 'ok' }), { timeout: 10_000 });
	});

	it('leaves out a disabled account', () => {
		const composition = accountGateway({
			agentAccounts: { mock: [{ id: 'mock', name: '', prefix: 'mock', aliases: [] }] },
			agents: { mock: { enabled: false } },
		}, 'linux');

		expect(composition.planUsage.read()).toEqual([]);
	});

	it('gives runs the Usage group', () => {
		const composition = gateway();

		const ids = composition.runs!.hubGroups.list().map(group => group.id);
		expect(ids).toContain('usage');
		expect(ids.indexOf('usage')).toBeGreaterThan(ids.indexOf('autopilot'));
		expect(ids.indexOf('usage')).toBeGreaterThan(ids.indexOf('subagents'));
	});

	it('defaults to full restoration and respects an explicitly saved compact setting', async () => {
		const composition = gateway();
		expect(composition.transcriptOptions().detail).toBe('full');

		await composition.host.writeSetting('resume.transcriptDetail', 'compact');

		expect(composition.transcriptOptions().detail).toBe('compact');

		await composition.host.writeSetting('resume.transcriptDetail', 'full');

		expect(composition.transcriptOptions().detail).toBe('full');
	});

	it('runs a background login with the environment its adapter names', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-wiring-'));
		// A login program that prints the page to open, naming the opener it was given, and ends on the pasted code.
		const login = path.join(root, 'login.cjs');
		fs.writeFileSync(login, "process.stdout.write(`https://login.test/?browser=${process.env.BROWSER ?? 'unset'}\\n`);\nprocess.stdin.once('data', () => process.exit(0));\n");
		const composition = createHeadlessComposition({
			root,
			log: () => undefined,
			adapters: [{
				...mockAdapter(),
				findCommandOverride: () => login,
				auth: [{ kind: 'oauth-browser', label: 'Mock account', terminalCommand: ['login'] }],
				backgroundLoginEnv: { BROWSER: 'none' },
			}],
			bridge: {
				registerSession: () => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }),
				updateTools: () => undefined,
				unregisterSession: () => undefined,
			},
		});
		cleanups.push(async () => {
			await composition.close();
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		});
		const urls: string[] = [];
		composition.control.onSignInUrl!((_, prompt) => { if (prompt) { urls.push(prompt.url); } });

		const outcome = composition.control.signIn('mock');

		await vi.waitFor(() => expect(urls).toEqual(['https://login.test/?browser=none']), { timeout: 10_000 });
		expect(composition.control.submitSignInCode('mock', 'code')).toBe(true);
		expect((await outcome).ok).toBe(true);
	});

	it('marks the agent signed out when it refuses a request for lack of credentials', async () => {
		const composition = gateway('auth-required');

		await composition.serviceOf('mock')!.respond(request('chat-auth'), () => undefined, new AbortController().signal).catch(() => undefined);

		await vi.waitFor(() => expect(composition.host.state.get('signedIn.mock')).toBe(false), { timeout: 10_000 });
	});

	it('redraws the page as signed out when an agent with a usage source refuses for lack of credentials', async () => {
		let reads = 0;
		const composition = gateway('auth-required', {
			read: async () => {
				reads++;
				return { windows: [{ label: '5h', usedPercent: 10 }] };
			},
		});
		// A fresh reading proves the account, so nothing about the usage would tell the page the sign-in expired.
		await composition.usage.refresh(composition.adapters[0], { launch: {} as never, askAgent: async () => undefined }, true);
		expect(composition.control.usage('mock').signedIn).toBe(true);

		const states: ControlState[] = [];
		const page = new ControlPage(composition.control, { openExternal: async () => { }, copyToClipboard: async () => { } });
		page.onState(state => { states.push(state); });
		await page.handle({ type: 'ready' });
		expect(states.at(-1)?.agents[0].signedIn).toBe('yes');

		await composition.serviceOf('mock')!.respond(request('chat-expired'), () => undefined, new AbortController().signal).catch(() => undefined);

		await vi.waitFor(() => expect(states.at(-1)?.agents[0].signedIn).toBe('no'), { timeout: 10_000 });
		expect(composition.host.state.get('signedIn.mock')).toBe(false);
		expect(reads).toBe(1);
	});
});
