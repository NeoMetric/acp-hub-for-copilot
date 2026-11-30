/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	order: [] as string[],
	info: [] as string[],
	logged: [] as Array<{ message: string; level?: string }>,
	failWith: undefined as string | undefined,
	disposed: 0,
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
	},
	window: {
		showInformationMessage: async (message: string) => { mocks.info.push(message); return undefined; },
	},
	Disposable: { from: (...items: Array<{ dispose(): void }>) => ({ dispose: () => items.forEach(item => item.dispose()) }) },
}));

vi.mock('../../src/extension', () => ({
	activate: async () => { mocks.order.push('base'); },
	deactivate: async () => undefined,
	hostServices: () => ({
		endpoint: async () => ({ baseUrl: 'http://127.0.0.1:1' }),
		promptFiles: {},
		log: (message: string, level?: string) => { mocks.logged.push({ message, level }); },
	}),
}));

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
	});

	it('activates the normal extension first, and still resolves, when VS Code refuses the proposed APIs', async () => {
		mocks.failWith = 'Extension \'NeoMetric.acp-hub-for-copilot\' CANNOT use API proposal: chatSessionsProvider.';

		await expect(activate(contextOf() as never)).resolves.toBeUndefined();

		expect(mocks.order).toEqual(['base']);
		expect(mocks.info).toHaveLength(1);
		expect(mocks.info[0]).toContain('"enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"]');
		expect(mocks.info[0]).toContain('argv.json');
		expect(mocks.logged.filter(entry => entry.message.includes('CANNOT use API proposal'))).toHaveLength(1);
		// What was registered before the refusal is undone.
		expect(mocks.disposed).toBe(2);
	});

	it('logs any other failure as an error and shows no notice', async () => {
		mocks.failWith = 'something else broke';

		await expect(activate(contextOf() as never)).resolves.toBeUndefined();

		expect(mocks.info).toEqual([]);
		expect(mocks.logged).toEqual([expect.objectContaining({ level: 'error', message: expect.stringContaining('something else broke') })]);
	});
});
