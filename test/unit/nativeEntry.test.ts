/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	order: [] as string[],
	logged: [] as Array<{ message: string; level?: string }>,
	failWith: undefined as string | undefined,
	/** Whether the mocked base activation has run; the window's services exist only after it. */
	activated: false,
	services: { log: (_message: string, _level?: string): void => undefined } as Record<string, unknown>,
	/** The options the base activation was given. */
	baseOptions: [] as unknown[],
}));

vi.mock('vscode', () => ({
	chat: { registerRemoteAgentHost: () => ({ dispose() { } }) },
	window: { showInformationMessage: async () => undefined },
}));

vi.mock('../../src/extension', () => ({
	activate: async (_context: unknown, options?: unknown) => { mocks.order.push('activate'); mocks.baseOptions.push(options); mocks.activated = true; },
	deactivate: async () => undefined,
	hostServices: () => mocks.activated ? mocks.services : undefined,
}));

vi.mock('../../src/hosts/vscode/ahpHost', () => ({
	registerAhpHost: () => {
		mocks.order.push('registerAhpHost');
		if (mocks.failWith) { throw new Error(mocks.failWith); }
		return { dispose() { } };
	},
}));

import { activate } from '../../src/extension.native';

function contextOf(): { subscriptions: unknown[] } {
	return { subscriptions: [] };
}

describe('the native entry', () => {
	beforeEach(() => {
		mocks.order.length = 0;
		mocks.logged.length = 0;
		mocks.activated = false;
		mocks.failWith = undefined;
		mocks.baseOptions.length = 0;
		mocks.services.log = (message: string, level?: string): void => { mocks.logged.push({ message, level }); };
	});

	it('activates the normal extension, then registers only the agent host (not the dormant runs harness)', async () => {
		const context = contextOf();

		await expect(activate(context as never)).resolves.toBeUndefined();

		expect(mocks.order).toEqual(['activate', 'registerAhpHost']);
		expect(mocks.baseOptions).toEqual([undefined]);
		expect(context.subscriptions).toHaveLength(1);
	});

	it('logs a refused proposal as a warning and still resolves', async () => {
		mocks.failWith = 'Extension \'NeoMetric.acp-hub-for-copilot\' CANNOT use API proposal: remoteAgentHost.';

		await expect(activate(contextOf() as never)).resolves.toBeUndefined();

		expect(mocks.logged).toEqual([expect.objectContaining({ level: 'warn', message: expect.stringContaining('CANNOT use API proposal') })]);
	});

	it('logs any other failure as an error', async () => {
		mocks.failWith = 'something else broke';

		await expect(activate(contextOf() as never)).resolves.toBeUndefined();

		expect(mocks.logged).toEqual([expect.objectContaining({ level: 'error', message: expect.stringContaining('something else broke') })]);
	});
});