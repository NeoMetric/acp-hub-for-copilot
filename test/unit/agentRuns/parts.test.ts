/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { editPartsOf, terminalOf, toolPartOf } from '../../../src/hosts/vscode/agentRuns/parts';
import type { ToolCard } from '../../../src/hosts/vscode/agentRuns/render';

const LANGUAGE = process.platform === 'win32' ? 'powershell' : 'bash';

function card(extra: Partial<ToolCard>): ToolCard {
	return { id: 't1', title: 'Title', kind: 'other', status: 'completed', ...extra };
}

describe('terminalOf', () => {
	it('is the command and output of a run_in_terminal card, with the output in terminal line ends', () => {
		const terminal = terminalOf(card({ clientTool: 'run_in_terminal', input: { command: 'ping -n 3 127.0.0.1' }, output: '\nPinging\nReply from 127.0.0.1' }));

		expect(terminal).toEqual({ command: 'ping -n 3 127.0.0.1', output: '\r\nPinging\r\nReply from 127.0.0.1' });
	});

	it('is also the command of an execute card, and has no output until there is some', () => {
		expect(terminalOf(card({ kind: 'execute', input: { command: 'ls' } }))).toEqual({ command: 'ls' });
	});

	it('shows output the agent wrapped in one code fence without the fence', () => {
		expect(terminalOf(card({ kind: 'execute', input: { command: 'echo hi' }, output: '```console\nhi\n```' }))).toEqual({ command: 'echo hi', output: 'hi' });
	});

	it('is undefined for another card, or a command that is not text', () => {
		expect(terminalOf(card({ kind: 'read', input: { command: 'ls' } }))).toBeUndefined();
		expect(terminalOf(card({ clientTool: 'run_in_terminal', input: { command: '' } }))).toBeUndefined();
		expect(terminalOf(card({ clientTool: 'run_in_terminal' }))).toBeUndefined();
	});
});

describe('toolPartOf', () => {
	it('carries terminal data for a terminal card', () => {
		const part = toolPartOf(card({ clientTool: 'run_in_terminal', input: { command: 'ls' }, output: 'a\nb' }));

		expect(part.toolSpecificData).toEqual({ commandLine: { original: 'ls' }, language: LANGUAGE, output: { text: 'a\r\nb' } });
	});

	it('carries no terminal data for a read card', () => {
		expect(toolPartOf(card({ kind: 'read' })).toolSpecificData).toBeUndefined();
	});

	it('shows a client tool that is not a terminal as a call with its input and output', () => {
		const part = toolPartOf(card({ clientTool: 'read_file', input: { path: 'a' }, output: 'text' }));

		expect(part.pastTenseMessage).toBe('Ran `read_file`');
		expect(part.toolSpecificData).toEqual({ input: JSON.stringify({ path: 'a' }, null, 2), output: 'text' });
	});
});

describe('toolPartOf for history', () => {
	it('leaves enablePartialUpdate unset, as the editor drops presentation from a partial update', () => {
		expect(toolPartOf(card({}), { history: true }).enablePartialUpdate).toBeUndefined();
	});

	it('still sets enablePartialUpdate on a live part', () => {
		expect(toolPartOf(card({})).enablePartialUpdate).toBe(true);
	});
});

describe('toolPartOf for subagents', () => {
	const task = (extra: Partial<ToolCard> = {}): ToolCard => card({ title: 'mcp__hub__task', input: { name: 'worker', description: 'Count files', prompt: 'List src' }, subagent: { name: 'worker', model: 'Claude Sonnet' }, ...extra });

	it('a subagent card carries the subagent data, with its result once it has one', () => {
		const running = toolPartOf(task({ status: 'in_progress' }));
		const done = toolPartOf(task({ output: '12 files' }));

		expect(running.toolSpecificData).toMatchObject({ description: 'Count files', agentName: 'worker', prompt: 'List src', modelName: 'Claude Sonnet' });
		expect((running.toolSpecificData as { result?: string }).result).toBeUndefined();
		expect(done.toolSpecificData).toMatchObject({ result: '12 files' });
		expect(done.invocationMessage).toBe('Count files');
		expect(done.subAgentInvocationId).toBeUndefined();
		expect(done.enablePartialUpdate).toBe(true);
	});

	it('a subagent card in history leaves partial updates off', () => {
		const part = toolPartOf(task({ output: 'x' }), { history: true });

		expect(part.enablePartialUpdate).toBeUndefined();
		expect(part.toolSpecificData).toMatchObject({ result: 'x' });
	});

	it('a child\'s card carries the id of its task card, live and in history, and no subagent data', () => {
		const child = card({ id: 'A:x', parentToolCallId: 'T', subagent: { name: 'inner' } });

		expect(toolPartOf(child).subAgentInvocationId).toBe('T');
		expect(toolPartOf(child).toolSpecificData).toBeUndefined();
		expect(toolPartOf(child, { history: true }).subAgentInvocationId).toBe('T');
		expect(toolPartOf(child, { history: true }).enablePartialUpdate).toBeUndefined();
	});

	it('a child\'s terminal card keeps its terminal data and nests', () => {
		const part = toolPartOf(card({ parentToolCallId: 'T', clientTool: 'run_in_terminal', input: { command: 'ls' } }), { history: true });

		expect(part.subAgentInvocationId).toBe('T');
		expect(part.toolSpecificData).toMatchObject({ commandLine: { original: 'ls' } });
	});

	it('an edit part of a child nests as well', () => {
		const parts = editPartsOf(card({ id: 'A:e1', kind: 'edit', parentToolCallId: 'T' }), [{ path: '/w/a.txt', editId: 'id1' }]);

		expect((parts[0] as vscode.ChatToolInvocationPart).subAgentInvocationId).toBe('T');
	});
});

describe('editPartsOf', () => {
	it('hides the first part without a partial update, and does the same for the fallback part', () => {
		const hidden = editPartsOf(card({ kind: 'edit' }), [{ path: '/w/a.txt', editId: 'id1' }])[0] as vscode.ChatToolInvocationPart;
		const fallback = editPartsOf(card({ kind: 'edit' }), [{ path: '/w/a.txt' }])[0] as vscode.ChatToolInvocationPart;

		expect(hidden.presentation).toBe('hidden');
		expect(hidden.enablePartialUpdate).toBeUndefined();
		expect(fallback.enablePartialUpdate).toBeUndefined();
	});

	it('draws each file with its edit id as Copilot does, behind a hidden tool part', () => {
		const parts = editPartsOf(card({ kind: 'edit' }), [{ path: '/w/a.txt', editId: 'id1' }]);

		expect(parts).toHaveLength(6);
		expect(parts[0]).toMatchObject({ toolCallId: 't1', presentation: 'hidden' });
		expect(parts[1]).toMatchObject({ value: '\n````\n' });
		expect(parts[2]).toMatchObject({ value: { fsPath: '/w/a.txt' }, isEdit: true, undoStopId: 'id1' });
		expect(parts[3]).toMatchObject({ uri: { fsPath: '/w/a.txt' }, edits: [] });
		expect(parts[4]).toMatchObject({ uri: { fsPath: '/w/a.txt' }, edits: true });
		expect(parts[5]).toMatchObject({ value: '\n````\n' });
	});

	it('shows the card, with the files it edited, when a file has no edit id', () => {
		const parts = editPartsOf(card({ kind: 'edit' }), [{ path: '/w/a.txt', editId: 'id1' }, { path: '/w/b.txt' }]);

		expect(parts).toHaveLength(1);
		expect(parts[0]).toMatchObject({ toolCallId: 't1', pastTenseMessage: 'Edited a.txt, b.txt' });
		expect((parts[0] as vscode.ChatToolInvocationPart).presentation).toBeUndefined();
	});
});
