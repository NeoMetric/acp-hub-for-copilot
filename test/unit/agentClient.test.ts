/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentSettings, LaunchContext } from '../../src/core/adapter';
import { AdapterNotInstalledError, AgentClient, readTokenUsage, type AgentChange } from '../../src/engine/acp/agentClient';
import type { Log } from '../../src/core/logging';
import { isAuthRequiredError, RpcConnectionClosedError, RpcError } from '../../src/engine/acp/rpc';

const MOCK_AGENT = path.resolve(__dirname, '..', 'fixtures', 'mock-acp-agent.cjs');

let temp: string;
let client: AgentClient | undefined;
/** The mode the next started process runs in; a test changes it between starts. */
let mockMode: string;
let log: Log;

beforeEach(() => {
	temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-client-'));
	mockMode = 'normal';
	log = () => { };
});

afterEach(() => {
	client?.dispose();
	client = undefined;
	vi.useRealTimers();
	// A killed agent can hold its working directory for a moment on Windows.
	try {
		fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	} catch {
		// Left to the temp folder's own clean-up.
	}
});

function testAdapter(overrides: Partial<AgentAdapter> = {}): AgentAdapter {
	return {
		id: 'test',
		displayName: 'Test',
		vendor: 'acphub-test',
		install: { kind: 'existing-cli', command: 'mock' },
		launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: { MOCK_ACP_MODE: mockMode } }),
		auth: [],
		settings: [],
		// The client never reads the model policy.
		modelPolicy: {} as AgentAdapter['modelPolicy'],
		...overrides,
	};
}

function launchContext(settings: AgentSettings = {}, entryPath = MOCK_AGENT): LaunchContext {
	return { entryPath, installDir: temp, storageDir: temp, settings, workspaceFolder: temp };
}

function createClient(adapter: AgentAdapter = testAdapter(), ctx: LaunchContext = launchContext()): AgentClient {
	client = new AgentClient(adapter, ctx, { log, storageDir: temp, clientVersion: '0.0.0' });
	return client;
}

async function reply(target: AgentClient, sessionId: string, text: string): Promise<string> {
	let reply = '';
	await target.prompt(sessionId, [{ type: 'text', text }], { onText: chunk => { reply += chunk; } });
	return reply;
}

describe('AgentClient', () => {
	it('authenticates through the agent using its advertised method', async () => {
		const target = createClient();
		await expect(target.signInWithMethod('mock-login')).resolves.toBeUndefined();
		await expect(target.signInWithMethod('unknown')).rejects.toThrow('not advertised');
	});

	it('removes the names a launch unsets from the inherited environment', async () => {
		process.env.ACP_TEST_SECRET = 'x';
		try {
			const target = createClient(testAdapter({
				launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: { MOCK_ACP_MODE: mockMode }, unsetEnv: ['ACP_TEST_SECRET'] }),
			}));
			const session = await target.createSession({ cwd: temp, mcpServers: [] });

			expect(await reply(target, session.sessionId, 'env:ACP_TEST_SECRET')).toBe('unset');
		} finally {
			delete process.env.ACP_TEST_SECRET;
		}
	});

	it('starts the agent, opens a session and streams a turn', async () => {
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });
		const chunks: string[] = [];

		const result = await target.prompt(session.sessionId, [{ type: 'text', text: 'hi' }], { onText: text => chunks.push(text) });

		expect(session.configOptions.map(option => option.id)).toEqual(['model', 'effort']);
		expect(chunks).toEqual(['hello']);
		expect(result.stopReason).toBe('end_turn');
		expect(result.usage?.inputTokens).toBe(3);
		expect(result.usage?.outputTokens).toBe(2);
		expect(target.availableAuthMethods.map(method => method.id)).toEqual(['mock-login']);
	});

	it('surfaces an authentication-required error and remembers that sign-in is needed', async () => {
		mockMode = 'auth-required';
		const target = createClient();

		const failure = await target.createSession({ cwd: temp, mcpServers: [] }).catch(error => error);

		expect(isAuthRequiredError(failure)).toBe(true);
		expect(target.requiresSignIn).toBe(true);
	});

	it('fails the request when the process dies mid-request, then restarts on the next one', async () => {
		mockMode = 'crash-mid-request';
		const target = createClient();
		const changes: AgentChange[] = [];
		target.onDidChange(change => changes.push(change));
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		const failure = await reply(target, session.sessionId, 'hi').catch(error => error);

		expect(failure).toBeInstanceOf(RpcConnectionClosedError);
		await vi.waitFor(() => expect(changes).toContain('exited'));

		mockMode = 'normal';
		const next = await target.createSession({ cwd: temp, mcpServers: [] });
		expect(await reply(target, next.sessionId, 'hi')).toBe('hello');
	});

	it('ignores a stdout line that is not JSON', async () => {
		mockMode = 'garbage';
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		expect(await reply(target, session.sessionId, 'hi')).toBe('hello');
	});

	it('cancels a running turn', async () => {
		mockMode = 'slow';
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });
		const chunks: string[] = [];

		const turn = target.prompt(session.sessionId, [{ type: 'text', text: 'hi' }], { onText: text => chunks.push(text) });
		await vi.waitFor(() => expect(chunks).toEqual(['working']));
		target.cancel(session.sessionId);

		expect((await turn).stopReason).toBe('cancelled');
	});

	it('stops the process after idleShutdownMinutes without use, and starts it again on the next request', async () => {
		const target = createClient(testAdapter(), launchContext({ idleShutdownMinutes: 1 }));
		const changes: AgentChange[] = [];
		target.onDidChange(change => changes.push(change));
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		expect(await reply(target, session.sessionId, 'hi')).toBe('hello');
		expect(target.isRunning).toBe(true);

		await vi.advanceTimersByTimeAsync(59_000);
		expect(target.isRunning).toBe(true);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(target.isRunning).toBe(false);
		vi.useRealTimers();
		await vi.waitFor(() => expect(changes).toContain('idle'), { timeout: 15_000 });

		const next = await target.createSession({ cwd: temp, mcpServers: [] });
		expect(await reply(target, next.sessionId, 'hi')).toBe('hello');
	});

	it('never stops an idle process when idleShutdownMinutes is 0', async () => {
		const target = createClient(testAdapter(), launchContext({ idleShutdownMinutes: 0 }));
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		await reply(target, session.sessionId, 'hi');
		await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

		expect(target.isRunning).toBe(true);
	});

	it('throws AdapterNotInstalledError when there is nothing to launch', async () => {
		const target = createClient(testAdapter(), launchContext({}, ''));

		const failure = await target.createSession({ cwd: temp, mcpServers: [] }).catch(error => error);

		expect(failure).toBeInstanceOf(AdapterNotInstalledError);
		expect(failure.message).toContain('ACP Hub sidebar');
		expect(target.isRunning).toBe(false);
	});

	it('reports a session the agent no longer has instead of creating one', async () => {
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		const failure = await reply(target, session.sessionId, 'forget').catch(error => error);

		expect(failure).toBeInstanceOf(RpcError);
		expect((failure as RpcError).code).toBe(-32602);
		expect(await reply(target, 'unknown-session', 'hi').catch(error => error)).toBeInstanceOf(RpcError);
		expect(await reply(target, session.sessionId, 'count')).toBe('new:1');
	});

	it('resumes a stored session under its own id', async () => {
		const target = createClient();

		const session = await target.resumeSession('stored-1', { cwd: temp, mcpServers: [] });

		expect(session.sessionId).toBe('stored-1');
		expect(await reply(target, 'stored-1', 'hi')).toBe('hello');
	});

	it('lets the adapter turn an error into its own', async () => {
		class LimitError extends Error { }
		const adapter = testAdapter({ mapError: error => error instanceof RpcError && error.code === -32602 ? new LimitError('limit reached') : undefined });
		const target = createClient(adapter);
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		const failure = await reply(target, session.sessionId, 'forget').catch(error => error);

		expect(failure).toBeInstanceOf(LimitError);
	});

	it('starts the process with the adapter environment, and lets mergeConfig change it', async () => {
		const adapter = testAdapter({
			launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: { MOCK_ACP_MODE: 'normal', FROM_ADAPTER: 'one', REMOVED: 'x' } }),
			mergeConfig: (settings, env) => {
				const merged: Record<string, string> = { ...env, MERGED: String(settings.flavor) };
				delete merged.REMOVED;
				return merged;
			},
		});
		const target = createClient(adapter, launchContext({ flavor: 'mint' }));
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		expect(await reply(target, session.sessionId, 'env:FROM_ADAPTER')).toBe('one');
		expect(await reply(target, session.sessionId, 'env:MERGED')).toBe('mint');
		expect(await reply(target, session.sessionId, 'env:REMOVED')).toBe('unset');
	});

	it('passes the adapter session parameters and the built-in-tools decision to the hook', async () => {
		const sessionParams = vi.fn(() => ({}));
		const adapter = testAdapter({ disableBuiltInTools: settings => settings.own === true, sessionParams });
		const target = createClient(adapter, launchContext({ own: true }));

		await target.createSession({ cwd: temp, mcpServers: [], systemPromptAppend: 'be brief', model: 'mock-2' });

		expect(sessionParams).toHaveBeenCalledWith({
			systemPromptAppend: 'be brief',
			replaceSystemPrompt: false,
			model: 'mock-2',
			disableBuiltInTools: true,
			reportEachModelCall: false,
			ephemeral: false,
			settings: { own: true },
			isNewSession: true,
		});
	});

	it('passes a run\'s tool groups and prompt choice to the hook, over the settings', async () => {
		const sessionParams = vi.fn(() => ({}));
		const target = createClient(testAdapter({ sessionParams, disableBuiltInTools: () => true }), launchContext({ replaceSystemPrompt: true }));

		await target.createSession({ cwd: temp, mcpServers: [], builtInTools: ['read'], replaceSystemPrompt: false });

		expect(sessionParams).toHaveBeenCalledWith(expect.objectContaining({
			builtInTools: ['read'],
			replaceSystemPrompt: false,
			disableBuiltInTools: false,
		}));
	});

	it('turns the built-in tools off for a run that enables no group', async () => {
		const sessionParams = vi.fn(() => ({}));
		const target = createClient(testAdapter({ sessionParams }));

		await target.createSession({ cwd: temp, mcpServers: [], builtInTools: [] });

		expect(sessionParams).toHaveBeenCalledWith(expect.objectContaining({ builtInTools: [], disableBuiltInTools: true }));
	});

	it('tells the adapter hook when a session is ephemeral', async () => {
		const sessionParams = vi.fn(() => ({}));
		const target = createClient(testAdapter({ sessionParams }));

		await target.createSession({ cwd: temp, mcpServers: [], ephemeral: true });

		expect(sessionParams).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
	});

	it('approves permission requests without a separate prompt', async () => {
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		expect(await reply(target, session.sessionId, 'permission')).toContain('allow_once');
	});

	it('sends a turn\'s permission request to its handler and answers the agent with the choice', async () => {
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });
		const asked: Array<{ sessionId: string; options: string[] }> = [];
		let text = '';

		await target.prompt(session.sessionId, [{ type: 'text', text: 'permission' }], {
			onText: chunk => { text += chunk; },
			onPermission: async ask => {
				asked.push({ sessionId: ask.sessionId, options: ask.options.map(option => option.optionId) });
				return { optionId: ask.options[ask.options.length - 1].optionId };
			},
		});

		expect(asked).toEqual([{ sessionId: session.sessionId, options: ['allow_once', 'reject_once'] }]);
		expect(text).toContain('reject_once');
	});

	it('answers the agent that a permission request was cancelled when the handler says so or fails', async () => {
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });
		const outcome = async (onPermission: () => Promise<{ cancelled: true }>) => {
			let text = '';
			await target.prompt(session.sessionId, [{ type: 'text', text: 'permission' }], { onText: chunk => { text += chunk; }, onPermission });
			return text;
		};

		expect(await outcome(async () => ({ cancelled: true }))).toContain('cancelled');
		expect(await outcome(async () => { throw new Error('gone'); })).toContain('cancelled');
	});

	it('hands a turn\'s tool call updates on in the order they arrive', async () => {
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });
		const updates: string[] = [];

		await target.prompt(session.sessionId, [{ type: 'text', text: 'toolcard' }], { onText: () => { }, onUpdate: update => { updates.push(update.sessionUpdate); } });

		expect(updates.filter(kind => kind.startsWith('tool_call'))).toEqual(['tool_call', 'tool_call_update']);
	});

	it('restarts a running agent when the launch context changes', async () => {
		const target = createClient();
		const changes: AgentChange[] = [];
		target.onDidChange(change => changes.push(change));
		await target.createSession({ cwd: temp, mcpServers: [] });

		await target.updateContext(launchContext({ idleTimeoutSeconds: 42 }));

		expect(changes).toEqual(['restarted']);
		expect(target.isRunning).toBe(false);
	});
});

describe('AgentClient forking', () => {
	const point = { messageId: 'm1', messageFingerprint: `sha256:${'a'.repeat(64)}`, messageOccurrence: 2 };

	it('only offers forking and deleting when the agent advertised them', async () => {
		const plain = createClient();
		await plain.ensureStarted();
		expect(plain.supportsFork).toBe(false);
		expect(plain.supportsDelete).toBe(false);
		plain.dispose();

		mockMode = 'fork';
		const forking = createClient();
		await forking.ensureStarted();
		expect(forking.supportsFork).toBe(true);
		expect(forking.supportsDelete).toBe(true);
	});

	it('sends the fork point in _meta next to what the adapter adds, and returns the new session', async () => {
		mockMode = 'fork';
		const target = createClient(testAdapter({ sessionParams: () => ({ _meta: { claudeCode: { options: { tools: [] } }, jetbrains: { other: 1 } } }) }));
		const source = await target.createSession({ cwd: temp, mcpServers: [] });

		const fork = await target.forkSession(source.sessionId, { cwd: temp, mcpServers: [] }, point);

		expect(fork.sessionId).not.toBe(source.sessionId);
		expect(JSON.parse(await reply(target, fork.sessionId, 'meta'))).toEqual({
			claudeCode: { options: { tools: [] } },
			jetbrains: { other: 1, air: { fork: { version: 1, ...point } } },
		});
	});

	it('forks without a fork point when none is given', async () => {
		mockMode = 'fork';
		const target = createClient();
		const source = await target.createSession({ cwd: temp, mcpServers: [] });

		const fork = await target.forkSession(source.sessionId, { cwd: temp, mcpServers: [] });

		expect(JSON.parse(await reply(target, fork.sessionId, 'meta'))).toBeNull();
	});

	it('fails a fork the agent answered without a session id', async () => {
		mockMode = 'fork-empty';
		const target = createClient();
		const source = await target.createSession({ cwd: temp, mcpServers: [] });

		await expect(target.forkSession(source.sessionId, { cwd: temp, mcpServers: [] }, point)).rejects.toThrow('without telling its id');
	});

	it('fails a fork the agent answered with the id of the source', async () => {
		mockMode = 'fork-same';
		const target = createClient();
		const source = await target.createSession({ cwd: temp, mcpServers: [] });

		await expect(target.forkSession(source.sessionId, { cwd: temp, mcpServers: [] }, point)).rejects.toThrow('id of the session it was asked to copy');
	});

	it('still lets a resume answer without an id', async () => {
		const target = createClient();

		const resumed = await target.resumeSession('s9', { cwd: temp, mcpServers: [] });

		expect(resumed.sessionId).toBe('s9');
	});

	it('deletes a session only where the agent advertised it', async () => {
		const plain = createClient();
		await plain.ensureStarted();
		expect(await plain.deleteSession('s1')).toBe(false);
		plain.dispose();

		mockMode = 'fork';
		const target = createClient();
		const session = await target.createSession({ cwd: temp, mcpServers: [] });

		expect(await target.deleteSession('s7')).toBe(true);
		expect(JSON.parse(await reply(target, session.sessionId, 'deleted'))).toEqual(['s7']);
	});
});

describe('readTokenUsage', () => {
	it('prefers the quota breakdown and names its cache fields', () => {
		const usage = readTokenUsage({
			usage: { inputTokens: 1, outputTokens: 1 },
			_meta: { quota: { token_count: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 4, cacheWriteInputTokens: 2 } } },
		});

		expect(usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 4, cachedWriteTokens: 2, totalTokens: 21, reasoningOutputTokens: undefined });
	});

	it('reads the standard usage field and ignores negative counts', () => {
		const usage = readTokenUsage({ usage: { inputTokens: 7, outputTokens: -3, cachedReadTokens: 2 } });

		expect(usage?.outputTokens).toBe(0);
		expect(usage?.totalTokens).toBe(9);
	});

	it('reads the usage the Antigravity server puts in the prompt result, with its thinking tokens', () => {
		const usage = readTokenUsage({ usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 45, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 195 } as never });

		expect(usage).toEqual({ inputTokens: 120, outputTokens: 75, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 195, reasoningOutputTokens: 45 });
	});

	it('leaves the output alone when the agent already counts thinking in it', () => {
		const usage = readTokenUsage({ usage: { inputTokens: 20, outputTokens: 80, thoughtTokens: 50, cachedReadTokens: 100, cachedWriteTokens: 0, totalTokens: 200 } as never });

		expect(usage).toEqual({ inputTokens: 20, outputTokens: 80, cachedReadTokens: 100, cachedWriteTokens: 0, totalTokens: 200, reasoningOutputTokens: 50 });
	});

	it('returns undefined without any usage', () => {
		expect(readTokenUsage({ stopReason: 'end_turn' })).toBeUndefined();
	});
});
