import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	folders: undefined as undefined | Array<{ uri: { scheme: string; fsPath: string } }>,
	focusListeners: new Set<(state: { focused: boolean }) => void>(),
	folderListeners: new Set<() => void>(),
	puts: [] as Array<{ endpoint: unknown; body: unknown }>,
	failPut: false,
}));

vi.mock('vscode', () => ({
	env: { sessionId: 'session-1' },
	window: {
		onDidChangeWindowState: (listener: (state: { focused: boolean }) => void) => {
			mocks.focusListeners.add(listener);
			return { dispose: () => mocks.focusListeners.delete(listener) };
		},
	},
	workspace: {
		get workspaceFolders() { return mocks.folders; },
		onDidChangeWorkspaceFolders: (listener: () => void) => {
			mocks.folderListeners.add(listener);
			return { dispose: () => mocks.folderListeners.delete(listener) };
		},
	},
}));

vi.mock('../../src/hosts/vscode/serverClient', () => ({
	putClientFolders: async (endpoint: unknown, body: unknown) => {
		mocks.puts.push({ endpoint, body });
		if (mocks.failPut) {
			throw new Error('down');
		}
	},
}));

import { ahpAddressOf, registerAhpHost } from '../../src/hosts/vscode/ahpHost';

type Endpoint = { baseUrl: string; token?: string };

function setup(initial: Endpoint | undefined, withApi = true) {
	const listeners = new Set<(endpoint: Endpoint | undefined) => void>();
	const registered: Array<{ name: string; address: string; connectionToken?: string }> = [];
	const disposed: string[] = [];
	const logs: Array<[string, string | undefined]> = [];
	const api = (host: { name: string; address: string; connectionToken?: string }) => {
		registered.push(host);
		return { dispose: () => { disposed.push(`${host.address}|${host.connectionToken}`); } };
	};
	const services = {
		endpoint: async () => {
			if (!initial) {
				throw new Error('not ready');
			}
			return initial;
		},
		onDidChangeEndpoint: (listener: (endpoint: Endpoint | undefined) => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		promptFiles: {},
		log: (message: string, level?: string) => { logs.push([message, level]); },
	};
	const registration = registerAhpHost({ services: services as never, api: (withApi ? api : undefined) as never });
	const emit = (endpoint: Endpoint | undefined) => listeners.forEach(listener => listener(endpoint));
	return { registration, registered, disposed, logs, emit };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
	mocks.folders = [{ uri: { scheme: 'file', fsPath: 'C:\\work\\a' } }, { uri: { scheme: 'vscode-remote', fsPath: '/x' } }];
	mocks.focusListeners.clear();
	mocks.folderListeners.clear();
	mocks.puts.length = 0;
	mocks.failPut = false;
});

describe('ahpHost', () => {
	it('builds the websocket address from the server endpoint', () => {
		expect(ahpAddressOf({ baseUrl: 'http://127.0.0.1:8445' })).toBe('ws://127.0.0.1:8445/ahp');
		expect(ahpAddressOf({ baseUrl: 'https://hub.example:1' })).toBe('wss://hub.example:1/ahp');
	});

	it('registers the host once the endpoint is ready', async () => {
		const { registered, emit } = setup(undefined);
		emit({ baseUrl: 'http://127.0.0.1:8445', token: 't1' });
		emit({ baseUrl: 'http://127.0.0.1:8445', token: 't1' });
		await flush();
		expect(registered).toEqual([{ name: 'ACP Hub', address: 'ws://127.0.0.1:8445/ahp', connectionToken: 't1' }]);
		expect(mocks.puts[0].body).toEqual({
			clientId: 'session-1', folders: ['C:\\work\\a'],
			pickers: {
				approval: { key: 'autoApprove', manual: 'default', allowAll: 'autoApprove' },
				mode: { key: 'mode', interactive: 'interactive', autopilot: 'autopilot' },
			},
		});
	});

	it('registers again when the token changes', async () => {
		const { registered, disposed, emit } = setup(undefined);
		emit({ baseUrl: 'http://127.0.0.1:8445', token: 't1' });
		emit({ baseUrl: 'http://127.0.0.1:8445', token: 't2' });
		await flush();
		expect(registered.map(host => host.connectionToken)).toEqual(['t1', 't2']);
		expect(disposed).toEqual(['ws://127.0.0.1:8445/ahp|t1']);
		emit(undefined);
		expect(disposed).toHaveLength(2);
	});

	it('reports the workspace folders when the window gains focus', async () => {
		const { emit } = setup(undefined);
		emit({ baseUrl: 'http://127.0.0.1:8445', token: 't1' });
		await flush();
		mocks.puts.length = 0;
		mocks.focusListeners.forEach(listener => listener({ focused: false }));
		await flush();
		expect(mocks.puts).toHaveLength(0);
		mocks.focusListeners.forEach(listener => listener({ focused: true }));
		mocks.folderListeners.forEach(listener => listener());
		await flush();
		expect(mocks.puts).toHaveLength(2);
	});

	it('forgets the folders on dispose', async () => {
		const { registration, emit } = setup(undefined);
		emit({ baseUrl: 'http://127.0.0.1:8445' });
		await flush();
		mocks.puts.length = 0;
		registration.dispose();
		await flush();
		expect(mocks.puts[0].body).toEqual({ clientId: 'session-1', folders: [] });
		expect(mocks.focusListeners.size).toBe(0);
	});

	it('logs a failed report at debug and carries on', async () => {
		mocks.failPut = true;
		const { logs, emit } = setup(undefined);
		emit({ baseUrl: 'http://127.0.0.1:8445' });
		await flush();
		expect(logs.some(([, level]) => level === 'debug')).toBe(true);
	});

	it('does nothing without the proposal', async () => {
		const { registered, logs, emit } = setup({ baseUrl: 'http://127.0.0.1:8445' }, false);
		emit({ baseUrl: 'http://127.0.0.1:8445' });
		await flush();
		expect(registered).toHaveLength(0);
		expect(mocks.puts).toHaveLength(0);
		expect(logs.filter(([, level]) => level === 'info')).toHaveLength(1);
	});
});
