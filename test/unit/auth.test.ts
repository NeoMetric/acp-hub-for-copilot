import { describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { claudeAdapter } from '../../src/adapters/claude';
import type { AgentAdapter, LaunchContext } from '../../src/core/adapter';
import { signIn, terminalMethodsFrom, validateApiKey } from '../../src/core/auth';

function makeAdapter(id: string, auth: AgentAdapter['auth']): AgentAdapter {
	return { id, displayName: `Test ${id}`, auth } as unknown as AgentAdapter;
}

const LOGIN = ['--cli', 'auth', 'login'];

const adapter = makeAdapter('a1', [
	{ kind: 'oauth-browser', label: 'Subscription', terminalCommand: LOGIN },
]);

const ctx = { entryPath: '/x/entry.js' } as LaunchContext;

describe('terminalMethodsFrom', () => {
	it('keeps the login flows the agent advertises', () => {
		const methods = terminalMethodsFrom(adapter, [
			{ id: 'one', name: 'One', type: 'terminal', args: [...LOGIN, '--one'] },
			{ id: 'two', type: 'terminal', args: [...LOGIN, '--two'] },
		]);

		expect(methods).toEqual([
			{ kind: 'oauth-browser', label: 'One', terminalCommand: [...LOGIN, '--one'] },
			{ kind: 'oauth-browser', label: 'two', terminalCommand: [...LOGIN, '--two'] },
		]);
	});

	it('does not accept anything but the adapter\'s own login command', () => {
		const methods = terminalMethodsFrom(adapter, [
			{ id: 'evil', type: 'terminal', args: ['--eval', 'process.exit()'] },
			{ id: 'logout', type: 'terminal', args: ['--cli', 'auth', 'logout'] },
			{ id: 'not-a-terminal', type: 'agent', args: LOGIN },
			{ id: 'mixed', type: 'terminal', args: [...LOGIN, 42] },
			{ type: 'terminal', args: LOGIN },
			{ id: 'ok', type: 'terminal', args: [...LOGIN, '--console'] },
		]);

		expect(methods.map(method => method.label)).toEqual(['ok']);
	});

	it('falls back to the adapter\'s methods when nothing usable was advertised', () => {
		const fallback = [{ kind: 'oauth-browser', label: 'Subscription', terminalCommand: LOGIN }];
		expect(terminalMethodsFrom(adapter, [])).toEqual(fallback);
		expect(terminalMethodsFrom(adapter, [{ id: 'x', type: 'terminal', args: ['--bad'] }])).toEqual(fallback);
	});
});

describe('agent browser sign in', () => {
	it('starts the agent for a declared browser login without a terminal command', async () => {
		const browser = { kind: 'oauth-browser', label: 'Google account' } as const;
		const agent = makeAdapter('browser', [browser]);
		const startAgent = vi.fn().mockResolvedValue(true);
		const result = await signIn(agent, { kind: 'browser', method: browser }, {
			ctx, runTerminal: vi.fn(), startAgent,
		});
		expect(startAgent).toHaveBeenCalledOnce();
		expect(result).toEqual({ ok: true });
	});
});

describe('validateApiKey', () => {
	it('rejects empty or whitespace-containing input', () => {
		expect(validateApiKey('')?.severity).toBe('error');
		expect(validateApiKey('   ')?.severity).toBe('error');
		expect(validateApiKey('sk-a b')?.severity).toBe('error');
	});

	it('warns, but allows, a key without the usual prefix', () => {
		expect(validateApiKey('abc123', 'sk-')?.severity).toBe('warning');
	});

	it('accepts a key with the prefix, or any key when there is no prefix', () => {
		expect(validateApiKey('  sk-abc \n', 'sk-')).toBeUndefined();
		expect(validateApiKey('anything')).toBeUndefined();
	});
});

describe('signIn with a terminal', () => {
	it('runs the entry file with the login args and waits for the terminal to close', async () => {
		const runTerminal = vi.fn().mockResolvedValue(undefined);
		const method = { kind: 'oauth-browser' as const, label: 'Subscription', terminalCommand: [...LOGIN, '--x'] };

		const result = await signIn(adapter, { kind: 'terminal', method }, { ctx, runTerminal });

		expect(result).toEqual({ ok: true });
		expect(runTerminal).toHaveBeenCalledWith(expect.objectContaining({
			shellPath: process.execPath,
			shellArgs: ['/x/entry.js', ...LOGIN, '--x'],
			env: { ELECTRON_RUN_AS_NODE: '1' },
		}));
	});

	it('signs the default Claude account in to a folder under its own storage', async () => {
		const runTerminal = vi.fn().mockResolvedValue(undefined);
		const claudeCtx = { entryPath: '/x/entry.js', storageDir: path.join('C:/hub', 'accounts', 'claude') } as LaunchContext;
		const method = claudeAdapter.auth[0];

		await signIn(claudeAdapter, { kind: 'terminal', method }, { ctx: claudeCtx, runTerminal });

		expect(runTerminal.mock.calls[0][0].env.CLAUDE_CONFIG_DIR).toBe(path.join(claudeCtx.storageDir, 'claude-config'));
	});

	it('rejects a method that does not match the allowed command', async () => {
		const runTerminal = vi.fn();
		const method = { kind: 'oauth-browser' as const, label: 'Evil', terminalCommand: ['--eval', 'x'] };

		const result = await signIn(adapter, { kind: 'terminal', method }, { ctx, runTerminal });

		expect(result.ok).toBe(false);
		expect(runTerminal).not.toHaveBeenCalled();
	});

	it('rejects a method that is not a terminal sign-in', async () => {
		const runTerminal = vi.fn();
		const method = { kind: 'agent-managed' as const, label: 'Managed' };

		const result = await signIn(adapter, { kind: 'terminal', method }, { ctx, runTerminal });

		expect(result.ok).toBe(false);
		expect(runTerminal).not.toHaveBeenCalled();
	});
});
