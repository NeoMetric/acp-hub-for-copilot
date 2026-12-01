/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RegisterModule from '../../src/hosts/vscode/agentRuns/register';

const mocks = vi.hoisted(() => ({
	order: [] as string[],
	info: [] as string[],
	logged: [] as Array<{ message: string; level?: string }>,
	failWith: undefined as string | undefined,
	disposed: 0,
	/** Whether the mocked base activation has run; the window's services exist only after it. */
	activated: false,
	/** What the base activation hands the entry once it has run. */
	services: { endpoint: () => new Promise<never>(() => undefined), onDidChangeEndpoint: () => () => undefined, promptFiles: {}, log: (_message: string, _level?: string): void => undefined } as Record<string, unknown>,
	registered: [] as Array<Record<string, unknown>>,
	/** The options the base activation was given. */
	baseOptions: [] as unknown[],
}));

vi.mock('vscode', () => ({
	lm: {
		registerLanguageModelChatProvider: () => ({ dispose() { mocks.disposed += 1; } }),
		selectChatModels: async () => [],
	},
	chat: {
		createChatParticipant: () => ({ dispose() { mocks.disposed += 1; } }),
		createChatSessionItemController: () => { throw new Error(mocks.failWith ?? 'unreachable'); },
		registerChatSessionContentProvider: () => ({ dispose() { } }),
		registerRemoteAgentHost: () => ({ dispose() { } }),
	},
	env: { sessionId: 's' },
	workspace: { workspaceFolders: undefined, onDidChangeWorkspaceFolders: () => ({ dispose() { } }) },
	window: {
		onDidChangeWindowState: () => ({ dispose() { } }),
		showInformationMessage: async (message: string) => { mocks.info.push(message); return undefined; },
	},
	Disposable: { from: (...items: Array<{ dispose(): void }>) => ({ dispose: () => items.forEach(item => item.dispose()) }) },
}));

vi.mock('../../src/extension', () => ({
	activate: async (_context: unknown, options?: unknown) => { mocks.order.push('activate'); mocks.baseOptions.push(options); mocks.activated = true; },
	deactivate: async () => undefined,
	hostServices: () => mocks.activated ? mocks.services : undefined,
}));

// The real registration, observed: when it ran and what it was given.
vi.mock('../../src/hosts/vscode/agentRuns/register', async importActual => {
	const actual = await importActual<typeof RegisterModule>();
	return {
		VENDOR: actual.VENDOR,
		registerAgentRuns: (deps: Record<string, unknown>) => {
			mocks.order.push('registerAgentRuns');
			mocks.registered.push(deps);
			return actual.registerAgentRuns(deps as never);
		},
	};
});

import { activate } from '../../src/extension.native';

function contextOf(): { globalState: { get<T>(key: string, fallback: T): T; update(): Promise<void> }; subscriptions: unknown[] } {
	return { globalState: { get: <T>(_key: string, fallback: T) => fallback, update: async () => undefined }, subscriptions: [] };
}

describe('the native entry', () => {
	beforeEach(() => {
		mocks.order.length = 0;
		mocks.info.length = 0;
		mocks.logged.length = 0;
		mocks.disposed = 0;
		mocks.activated = false;
		mocks.registered.length = 0;
		mocks.baseOptions.length = 0;
		mocks.services.log = (message: string, level?: string): void => { mocks.logged.push({ message, level }); };
	});

	it('activates the normal extension first, and still resolves, when VS Code refuses the proposed APIs', async () => {
		mocks.failWith = 'Extension \'NeoMetric.acp-hub-for-copilot\' CANNOT use API proposal: chatSessionsProvider.';

		await expect(activate(contextOf() as never)).resolves.toBeUndefined();

		expect(mocks.order).toEqual(['activate', 'registerAgentRuns']);
		expect(mocks.registered).toEqual([expect.objectContaining({ endpoint: mocks.services.endpoint, promptFiles: mocks.services.promptFiles, log: mocks.services.log })]);
		expect(mocks.info).toHaveLength(1);
		expect(mocks.info[0]).toContain('"enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"]');
		expect(mocks.info[0]).toContain('argv.json');
		expect(mocks.logged.filter(entry => entry.message.includes('CANNOT use API proposal'))).toHaveLength(1);
		// What was registered before the refusal is undone.
		expect(mocks.disposed).toBe(2);
	});

	it('has the base activation keep the session type\'s model vendor in the manifest it rewrites', async () => {
		mocks.failWith = 'something else broke';

		await activate(contextOf() as never);

		// The base activation rewrites the installed manifest's vendors at start; without this the
		// next start no longer knows the vendor and the session type shows "No models available".
		expect(mocks.baseOptions).toEqual([{ keptVendors: ['acp-hub-runs'] }]);
	});

	it('logs any other failure as an error and shows no notice', async () => {
		mocks.failWith = 'something else broke';

		await expect(activate(contextOf() as never)).resolves.toBeUndefined();

		expect(mocks.info).toEqual([]);
		expect(mocks.logged).toEqual([expect.objectContaining({ level: 'error', message: expect.stringContaining('something else broke') })]);
	});
});
