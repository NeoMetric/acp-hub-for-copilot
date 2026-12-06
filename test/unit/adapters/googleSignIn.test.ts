import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { googleSignInAction } from '../../../src/adapters/googleSignIn';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));

function agent(capabilities: object) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
	});
	const requests: Array<{ id: number; method?: string; params?: unknown; result?: unknown }> = [];
	const send = (message: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	child.stdin.on('data', (chunk: Buffer) => {
		const request = JSON.parse(chunk.toString());
		requests.push(request);
		if (request.method === 'initialize') {
			send({ id: request.id, result: capabilities });
		}
	});
	spawn.mockReturnValueOnce(child);
	return { requests, send };
}

describe('Google account authentication', () => {
	it('only sends logout when the CLI advertises support', async () => {
		const unsupported = agent({});
		await expect(googleSignInAction('agy.exe', 'logout')).rejects.toThrow('does not support signing out');
		expect(unsupported.requests.map(request => request.method)).toEqual(['initialize']);

		const supported = agent({ agentCapabilities: { auth: { logout: {} } } });
		const logout = googleSignInAction('agy.exe', 'logout');
		await vi.waitFor(() => expect(supported.requests[1]).toMatchObject({ method: 'logout', params: {} }));
		supported.send({ id: supported.requests[1].id, result: {} });
		await expect(logout).resolves.toBeUndefined();
	});

	it('uses personal OAuth, reports the browser request, and cancels a pending sign-in', async () => {
		const supported = agent({ authMethods: [{ id: 'oauth-business' }, { id: 'oauth-personal' }] });
		const onUrl = vi.fn();
		const login = new AbortController();
		const signIn = googleSignInAction('agy.exe', 'authenticate', onUrl, login.signal);
		await vi.waitFor(() => expect(supported.requests[1]).toMatchObject({
			method: 'authenticate', params: { methodId: 'oauth-personal' },
		}));
		supported.send({ id: 42, method: 'elicitation/create', params: {
			mode: 'url', url: 'https://accounts.google.com/example', message: 'Choose an account.',
		} });
		await vi.waitFor(() => expect(supported.requests[2]).toMatchObject({ id: 42, result: { action: 'accept' } }));
		expect(onUrl).toHaveBeenCalledWith({ url: 'https://accounts.google.com/example', message: 'Choose an account.' });
		const canceled = expect(signIn).rejects.toThrow('Google sign-in was canceled.');
		login.abort();
		await canceled;
	});
});
