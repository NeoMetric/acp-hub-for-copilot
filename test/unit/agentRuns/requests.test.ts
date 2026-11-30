/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it, vi } from 'vitest';
import { RequestAnswerer, type ApprovalPolicy, type RequestPorts, type ToolResultWire } from '../../../src/hosts/vscode/agentRuns/requests';
import type { RunPermissionOptionWire, RunRequestWire } from '../../../src/hosts/http/wire';

const OPTIONS: RunPermissionOptionWire[] = [
	{ optionId: 'a1', name: 'Always', kind: 'allow_always' },
	{ optionId: 'a2', name: 'Allow', kind: 'allow_once' },
	{ optionId: 'r1', name: 'Reject', kind: 'reject_once' },
];

function permission(permissionKind: 'edit' | 'execute' | 'fetch' | 'other', detail?: string, options = OPTIONS): RunRequestWire {
	return { kind: 'permission', id: 'q1', title: 'Do it', permissionKind, detail, options };
}

function setup(policy: Partial<ApprovalPolicy> = {}, confirm: RequestPorts['confirm'] = () => Promise.resolve(true)) {
	const ports = {
		confirm: vi.fn(confirm),
		invokeTool: vi.fn((): Promise<ToolResultWire> => Promise.resolve({ content: [{ type: 'text', text: 'ok' }] })),
	};
	const dropped = new Set<string>();
	const answerer = new RequestAnswerer(ports, () => ({ approveAll: false, editRules: {}, ...policy }), dropped);
	return { ports, dropped, answerer };
}

const NOT_CANCELLED = (): boolean => false;

describe('RequestAnswerer permissions', () => {
	it('allows everything when approveAll is set, without a card', async () => {
		const { answerer, ports } = setup({ approveAll: true });

		expect(await answerer.answer(permission('execute', 'ls'), NOT_CANCELLED)).toEqual({ id: 'q1', permission: { optionId: 'a2' } });
		expect(ports.confirm).not.toHaveBeenCalled();
	});

	it('allows an edit without a card when no rule is set', async () => {
		const { answerer, ports } = setup();

		expect(await answerer.answer(permission('edit', 'src/a.ts'), NOT_CANCELLED)).toEqual({ id: 'q1', permission: { optionId: 'a2' } });
		expect(ports.confirm).not.toHaveBeenCalled();
	});

	it('asks for an edit whose path matches a false rule, and rejects on no', async () => {
		const { answerer, ports } = setup({ editRules: { '**/.env': false, '**/*.md': true } }, () => Promise.resolve(false));

		const reply = await answerer.answer(permission('edit', 'a.ts, dir/.env'), NOT_CANCELLED);

		expect(ports.confirm).toHaveBeenCalledWith('Do it', 'a.ts, dir/.env');
		expect(reply).toEqual({ id: 'q1', permission: { optionId: 'r1' } });
	});

	it('allows an edit matching only a true rule without a card', async () => {
		const { answerer, ports } = setup({ editRules: { '**/*.md': true } });

		await answerer.answer(permission('edit', 'docs/a.md'), NOT_CANCELLED);

		expect(ports.confirm).not.toHaveBeenCalled();
	});

	it('asks for a fetch, and allows with the allow_once option on yes', async () => {
		const { answerer, ports } = setup();

		const reply = await answerer.answer(permission('fetch'), NOT_CANCELLED);

		expect(ports.confirm).toHaveBeenCalledWith('Do it', 'Do it');
		expect(reply).toEqual({ id: 'q1', permission: { optionId: 'a2' } });
	});

	it('falls back to allow_always, and to cancelled when there is no reject option', async () => {
		const yes = setup();
		const no = setup({}, () => Promise.resolve(false));

		expect(await yes.answerer.answer(permission('other', undefined, [OPTIONS[0]]), NOT_CANCELLED)).toEqual({ id: 'q1', permission: { optionId: 'a1' } });
		expect(await no.answerer.answer(permission('other', undefined, [OPTIONS[1]]), NOT_CANCELLED)).toEqual({ id: 'q1', permission: { cancelled: true } });
	});

	it('rejects without a card when cancelled before it', async () => {
		const { answerer, ports } = setup({ approveAll: true });

		const reply = await answerer.answer(permission('fetch'), () => true);

		expect(ports.confirm).not.toHaveBeenCalled();
		expect(reply).toEqual({ id: 'q1', permission: { optionId: 'r1' } });
	});

	it('rejects, never allows, when cancelled while the card was open', async () => {
		let cancelled = false;
		const { answerer } = setup({}, () => { cancelled = true; return Promise.resolve(true); });

		const reply = await answerer.answer(permission('fetch'), () => cancelled);

		expect(reply).toEqual({ id: 'q1', permission: { optionId: 'r1' } });
	});

	it('rejects when the card throws', async () => {
		const { answerer } = setup({}, () => Promise.reject(new Error('boom')));

		expect(await answerer.answer(permission('execute', 'ls'), NOT_CANCELLED)).toEqual({ id: 'q1', permission: { optionId: 'r1' } });
	});
});

describe('RequestAnswerer client tools', () => {
	const call: RunRequestWire = { kind: 'client_tool_call', id: 'c1', name: 'read_file', input: { path: 'a' } };

	it('runs the tool and replies with its result', async () => {
		const { answerer, ports } = setup();

		expect(await answerer.answer(call, NOT_CANCELLED)).toEqual({ id: 'c1', toolResult: { content: [{ type: 'text', text: 'ok' }] } });
		expect(ports.invokeTool).toHaveBeenCalledWith('read_file', { path: 'a' });
	});

	it('answers a dropped tool with an error and calls nothing', async () => {
		const { answerer, ports, dropped } = setup();
		dropped.add('read_file');

		const reply = await answerer.answer(call, NOT_CANCELLED);

		expect(reply).toMatchObject({ id: 'c1', toolResult: { isError: true } });
		expect(ports.invokeTool).not.toHaveBeenCalled();
	});

	it('drops a tool with no implementation and answers with an error', async () => {
		const { answerer, ports, dropped } = setup();
		ports.invokeTool.mockRejectedValueOnce(new Error('Tool read_file does not have an implementation registered.'));

		const reply = await answerer.answer(call, NOT_CANCELLED);

		expect(dropped.has('read_file')).toBe(true);
		expect(reply).toMatchObject({ toolResult: { isError: true, content: [{ type: 'text', text: expect.stringContaining('does not have an implementation registered') }] } });
	});

	it('returns any other failure as an error result without dropping the tool', async () => {
		const { answerer, ports, dropped } = setup();
		ports.invokeTool.mockRejectedValueOnce(new Error('disk on fire'));

		const reply = await answerer.answer(call, NOT_CANCELLED);

		expect(dropped.size).toBe(0);
		expect(reply).toMatchObject({ toolResult: { isError: true, content: [{ type: 'text', text: 'disk on fire' }] } });
	});
});
