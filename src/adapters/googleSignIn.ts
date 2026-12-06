import { spawn } from 'node:child_process';
import * as os from 'node:os';
import { children, killTree, trackChild } from '../core/processHost';
import { JsonRpcConnection } from '../engine/acp/rpc';
import { APP_DATA_DIR, callHub, startHub } from './googleHub';

const START_TIMEOUT_MS = 20_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export async function googleAccountEmail(entryPath: string): Promise<string | undefined> {
	const hub = await startHub(entryPath, os.tmpdir());
	try {
		for (let attempt = 0; attempt < 10; attempt++) {
			const status = await callHub(hub, 'GetUserStatus', {}) as { userStatus?: { email?: unknown } };
			const email = status.userStatus?.email;
			if (typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email)) {
				return email;
			}
			if (attempt < 9) {
				await new Promise<void>(resolve => setTimeout(resolve, 500));
			}
		}
		return undefined;
	} finally {
		await hub.stop();
	}
}

/** Runs the CLI's authentication RPCs independently of any chat process. */
export async function googleSignInAction(
	entryPath: string,
	action: 'authenticate' | 'logout',
	onUrl?: (prompt: { url: string; message: string }) => void,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' };
	for (const key of Object.keys(env)) {
		if (/^(GEMINI_API_KEY|GOOGLE_API_KEY)$/i.test(key)) {
			delete env[key];
		}
	}
	const child = spawn(entryPath, ['acp', `--app-data-dir=${APP_DATA_DIR}`], {
		cwd: os.tmpdir(), env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
		detached: process.platform !== 'win32',
	});
	const rpc = new JsonRpcConnection(child.stdout, child.stdin);
	const pid = child.pid;
	if (pid !== undefined) {
		trackChild(pid);
		child.once('exit', () => children.delete(pid));
	}
	child.once('error', error => rpc.dispose(error));
	const cancel = (): void => rpc.dispose(new Error('Google sign-in was canceled.'));
	signal?.addEventListener('abort', cancel, { once: true });
	rpc.onRequest('elicitation/create', params => {
		const prompt = params as { mode?: unknown; url?: unknown; message?: unknown } | undefined;
		if (action !== 'authenticate' || !onUrl || prompt?.mode !== 'url' ||
			typeof prompt.url !== 'string' || !/^https:\/\//i.test(prompt.url)) {
			return { action: 'decline' };
		}
		onUrl({ url: prompt.url, message: typeof prompt.message === 'string' ? prompt.message : 'Open this page to sign in.' });
		return { action: 'accept' };
	});
	try {
		const response = await rpc.request<{
			agentCapabilities?: { auth?: { logout?: object } };
			authMethods?: { id: string }[];
		}>('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: START_TIMEOUT_MS });
		if (action === 'logout') {
			if (!response.agentCapabilities?.auth?.logout) {
				throw new Error('This Antigravity CLI version does not support signing out over ACP.');
			}
			await rpc.request('logout', {}, { timeoutMs: START_TIMEOUT_MS });
		} else {
			const methodId = 'oauth-personal';
			if (!response.authMethods?.some(method => method.id === methodId)) {
				throw new Error('This Antigravity CLI version does not offer Google account sign-in.');
			}
			await rpc.request('authenticate', { methodId }, { timeoutMs: LOGIN_TIMEOUT_MS });
		}
	} finally {
		signal?.removeEventListener('abort', cancel);
		rpc.dispose();
		if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
			await killTree(pid);
		}
	}
}
