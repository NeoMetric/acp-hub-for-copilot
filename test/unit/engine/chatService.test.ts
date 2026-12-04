/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../../../src/core/adapter';
import { AgentClient } from '../../../src/engine/acp/agentClient';
import { ChatService, type ChatServiceDeps } from '../../../src/engine/chat/ChatService';
import type { ChatMessage, ChatRequest, ToolResult } from '../../../src/engine/model/chat';
import type { StreamEvent } from '../../../src/engine/model/stream';
import type { HostPort } from '../../../src/engine/ports/host';

const MOCK_AGENT = path.resolve(__dirname, '..', '..', 'fixtures', 'mock-acp-agent.cjs');

const adapter: AgentAdapter = {
	id: 'mock',
	displayName: 'Mock',
	vendor: 'acphub-mock',
	install: { kind: 'existing-cli', command: 'node' },
	launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: {} }),
	auth: [],
	settings: [],
	modelPolicy: {} as AgentAdapter['modelPolicy'],
};

function memoryState() {
	const values = new Map<string, unknown>();
	return {
		get: <T>(key: string): T | undefined => values.get(key) as T | undefined,
		update: (key: string, value: unknown): Promise<void> => { values.set(key, value); return Promise.resolve(); },
		keys: (): readonly string[] => [...values.keys()],
	};
}

/** A host that runs nowhere: it names the chat and leaves the tools to the caller. */
function fakeHost(): HostPort {
	return {
		log: () => undefined,
		state: memoryState(),
		secrets: {
			get: () => Promise.resolve(undefined),
			set: () => Promise.resolve(),
			delete: () => Promise.resolve(),
		},
		settings: { get: () => undefined },
		storageRoot: '',
		chatIdentity: request => ({ id: request.chatId, cwd: process.cwd(), workspaceFolders: [] }),
		promptOf: () => undefined,
		stripHostSections: text => text,
		chatWideContextOf: () => undefined,
		executeTool: (): Promise<ToolResult> => Promise.resolve({ content: [] }),
		ui: {
			requestSignIn: () => undefined,
			notify: () => Promise.resolve(undefined),
			openExternal: () => Promise.resolve(),
		},
	};
}

const cleanups: Array<() => Promise<void>> = [];

/** A service over the mock ACP agent, which behaves as `MOCK_ACP_MODE` says. */
function service(mode = 'normal', deps: Partial<ChatServiceDeps> = {}): ChatService {
	const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-engine-'));
	const created = new ChatService({
		adapter: { ...adapter, launch: () => ({ command: process.execPath, args: [MOCK_AGENT], env: { MOCK_ACP_MODE: mode } }) },
		host: fakeHost(),
		bridge: {
			registerSession: () => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }),
			updateTools: () => undefined,
			unregisterSession: () => undefined,
		},
		resolveLaunch: () => Promise.resolve({ entryPath: MOCK_AGENT, installDir: '', storageDir, workspaceFolder: process.cwd(), settings: {} }),
		...deps,
	});
	cleanups.push(async () => {
		await created.close();
		// The agent ran in the store, and a process keeps the folder it runs in until it is gone.
		try {
			fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {
			// Left to the temp folder's own clean-up.
		}
	});
	return created;
}

const request = (chatId: string, text = 'hi', turns = 1): ChatRequest => {
	const messages: ChatMessage[] = [];
	for (let index = 1; index <= turns; index++) {
		messages.push({ role: 'user', parts: [{ type: 'text', text: index === 1 ? text : `${text} ${index}` }] });
		if (index < turns) {
			messages.push({ role: 'assistant', parts: [{ type: 'text', text: 'hello' }] });
		}
	}
	return { chatId, cwd: process.cwd(), messages, tools: [], model: 'mock-model' };
};

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
	vi.restoreAllMocks();
});

describe('ChatService', () => {
	it('streams a turn as text and then finishes it', async () => {
		const chat = service();
		const events: StreamEvent[] = [];

		await chat.respond(request('chat-1'), event => events.push(event), new AbortController().signal);

		expect(events[0]).toEqual({ type: 'text', text: 'hello' });
		expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end_turn' });
		expect(events.some(event => event.type === 'error')).toBe(false);
	});

	it('continues the same agent session when the chat comes back', async () => {
		const created = vi.spyOn(AgentClient.prototype, 'createSession');
		const chat = service();

		await chat.respond(request('chat-2'), () => undefined, new AbortController().signal);
		await chat.respond(request('chat-2', 'hi', 2), () => undefined, new AbortController().signal);

		expect(created).toHaveBeenCalledTimes(1);
	});

	it.each(['on', 'off'])('uses the adapter tool presentation with tool search %s', async toolSearch => {
		const registerSession = vi.fn((..._args: unknown[]) => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }));
		const toolPresentation = vi.fn((settings: Record<string, unknown>) => settings.toolSearch === 'off' ? undefined : 'catalog' as const);
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-engine-'));
		const chat = service('normal', {
			adapter: { ...adapter, toolPresentation },
			bridge: { registerSession, updateTools: () => undefined, unregisterSession: () => undefined },
			resolveLaunch: () => Promise.resolve({ entryPath: MOCK_AGENT, installDir: '', storageDir, workspaceFolder: process.cwd(), settings: { toolSearch } }),
		});
		// After the service's own clean-up, which stops the agent that runs in the folder.
		cleanups.push(async () => {
			try {
				fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
			} catch {
				// Left to the temp folder's own clean-up.
			}
		});

		await chat.respond(request('chat-deferred'), () => undefined, new AbortController().signal);

		expect(toolPresentation).toHaveBeenCalledWith({ toolSearch });
		expect(registerSession.mock.calls[0][2]).toMatchObject({ toolPresentation: toolSearch === 'off' ? undefined : 'catalog' });
	});

	it('gives every chat its own session', async () => {
		const created = vi.spyOn(AgentClient.prototype, 'createSession');
		const chat = service();

		await chat.respond(request('chat-a'), () => undefined, new AbortController().signal);
		await chat.respond(request('chat-b'), () => undefined, new AbortController().signal);

		expect(created).toHaveBeenCalledTimes(2);
	});

	it('closes during a request without leaving a rejection behind', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
		process.on('unhandledRejection', onUnhandled);
		try {
			const chat = service('slow');
			const events: StreamEvent[] = [];
			const running = chat.respond(request('chat-3'), event => events.push(event), new AbortController().signal);

			while (events.length === 0) {
				await new Promise(resolve => setTimeout(resolve, 10));
			}
			await chat.close();
			await running;
			await new Promise(resolve => setTimeout(resolve, 50));

			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('reports the usage it counted', async () => {
		const chat = service();

		await chat.respond(request('chat-4'), () => undefined, new AbortController().signal);

		expect(chat.usage()).toMatchObject({ calls: expect.any(Number) });
	});

	it('does not start an agent the host disabled', async () => {
		const created = vi.spyOn(AgentClient.prototype, 'createSession');
		const chat = service('normal', { isEnabled: () => false });

		await expect(chat.respond(request('chat-off'), () => undefined, new AbortController().signal))
			.rejects.toThrow('turn it on or add an account');

		expect(created).not.toHaveBeenCalled();
	});

	it('starts the agent again once the host enables it, without a restart', async () => {
		const created = vi.spyOn(AgentClient.prototype, 'createSession');
		const enabled = { value: false };
		const chat = service('normal', { isEnabled: () => enabled.value });
		await expect(chat.respond(request('chat-later'), () => undefined, new AbortController().signal)).rejects.toThrow(/turned off/);

		enabled.value = true;
		const events: StreamEvent[] = [];
		await chat.respond(request('chat-later'), event => events.push(event), new AbortController().signal);

		expect(created).toHaveBeenCalledTimes(1);
		expect(events.some(event => event.type === 'text')).toBe(true);
	});
});

describe('ChatService usage tool', () => {
	const readFile = { name: 'read_file', description: 'd', inputSchema: {} };
	const entries = [{ account: 'a', status: 'ok' as const, windows: [] }];

	function usageService(options: { settings?: Record<string, boolean>; reader?: boolean; read?: ReturnType<typeof vi.fn> } = {}) {
		const read = options.read ?? vi.fn(() => entries);
		const registerSession = vi.fn((..._args: unknown[]) => Promise.resolve({ url: 'http://127.0.0.1:1/mcp', token: 'token' }));
		const updateTools = vi.fn((..._args: unknown[]) => undefined);
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-engine-'));
		const chat = service('normal', {
			bridge: { registerSession, updateTools, unregisterSession: () => undefined },
			resolveLaunch: () => Promise.resolve({ entryPath: MOCK_AGENT, installDir: '', storageDir, workspaceFolder: process.cwd(), settings: options.settings ?? {} }),
			...(options.reader === false ? {} : { readUsage: read as never }),
		});
		cleanups.push(async () => {
			try {
				fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
			} catch {
				// Left to the temp folder's own clean-up.
			}
		});
		const registered = () => (registerSession.mock.calls[0][0] as Array<{ name: string }>).map(tool => tool.name);
		const execute = () => registerSession.mock.calls[0][1] as (name: string, input: unknown, signal: AbortSignal) => Promise<ToolResult | undefined>;
		return { chat, read, registerSession, updateTools, registered, execute };
	}

	const withTools = (chatId: string, tools: ChatRequest['tools'], turns = 1): ChatRequest => ({ ...request(chatId, 'hi', turns), tools });
	const go = (chat: ChatService, req: ChatRequest) => chat.respond(req, () => undefined, new AbortController().signal);

	it('offers the usage tool beside the client\'s tools when the setting is on', async () => {
		const { chat, registered, updateTools } = usageService();

		await go(chat, withTools('u-on', [readFile]));

		expect(registered()).toEqual(['read_file', 'usage']);
		expect(updateTools.mock.calls.length).toBeGreaterThan(0);
		for (const call of updateTools.mock.calls) {
			expect((call[1] as Array<{ name: string }>).map(tool => tool.name)).toEqual(['read_file', 'usage']);
		}
	});

	it('registers exactly the client\'s tools with the setting off', async () => {
		const { chat, registered, updateTools } = usageService({ settings: { usageTool: false } });

		await go(chat, withTools('u-off', [readFile]));

		expect(registered()).toEqual(['read_file']);
		for (const call of updateTools.mock.calls) {
			expect(call[1]).toEqual([readFile]);
		}
	});

	it('registers exactly the client\'s tools without a reader', async () => {
		const { chat, registered, updateTools } = usageService({ reader: false });

		await go(chat, withTools('u-none', [readFile]));

		expect(registered()).toEqual(['read_file']);
		for (const call of updateTools.mock.calls) {
			expect(call[1]).toEqual([readFile]);
		}
	});

	it('offers no tool to a request with no client tools', async () => {
		const created = vi.spyOn(AgentClient.prototype, 'createSession');
		const { chat, registered } = usageService();

		await go(chat, request('chat-title'));

		expect(registered()).toEqual([]);
		expect(created.mock.calls[0][0].systemPromptAppend).toBeUndefined();
	});

	it('lets a client tool named usage win', async () => {
		const clientUsage = { name: 'usage', description: 'client', inputSchema: {} };
		const { chat, read, registerSession, registered, execute } = usageService();

		await go(chat, withTools('u-win', [readFile, clientUsage]));

		expect(registered()).toEqual(['read_file', 'usage']);
		expect((registerSession.mock.calls[0][0] as Array<{ description: string }>)[1].description).toBe('client');
		await execute()('usage', {}, new AbortController().signal);
		expect(read).not.toHaveBeenCalled();
	});

	it('answers a usage call in the server', async () => {
		const { chat, read, execute } = usageService();
		await go(chat, withTools('u-answer', [readFile]));

		const result = await execute()('usage', {}, new AbortController().signal);

		expect(read).toHaveBeenCalled();
		expect(JSON.parse((result?.content[0] as { text: string }).text)).toEqual(entries);
	});

	it('keeps the tool out of the tool comparison', async () => {
		const created = vi.spyOn(AgentClient.prototype, 'createSession');
		const { chat } = usageService();

		await go(chat, withTools('u-same', [readFile]));
		await go(chat, withTools('u-same', [readFile], 2));

		expect(created).toHaveBeenCalledTimes(1);
	});
});
