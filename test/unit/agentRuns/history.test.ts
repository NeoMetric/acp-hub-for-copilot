/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { historyOf } from '../../../src/hosts/vscode/agentRuns/history';
import { toolPartOf } from '../../../src/hosts/vscode/agentRuns/parts';
import type { ToolCard } from '../../../src/hosts/vscode/agentRuns/render';
import type { RunEventWire, RunLogEntryWire, RunLogWire } from '../../../src/hosts/http/wire';

function text(turn: number, value: string): RunLogEntryWire {
	return { at: 1, turn, type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } };
}

function prompt(turn: number, value: string): RunLogEntryWire {
	return { at: 1, turn, type: 'prompt', prompt: [{ type: 'text', text: value }] };
}

function promptWithId(turn: number, value: string, requestId: string): RunLogEntryWire {
	return { at: 1, turn, type: 'prompt', prompt: [{ type: 'text', text: value }], requestId };
}

function log(runId: string, entries: RunLogEntryWire[]): RunLogWire {
	return { runId, agent: 'claude', model: 'claude/sonnet', preset: 'agent-tools', entries };
}

describe('historyOf', () => {
	it('a later prompt entry in a turn keeps the turn\'s first prompt and requestId', () => {
		const { turns } = historyOf([log('r1', [
			promptWithId(1, 'start a worker', 'req-1'),
			text(1, 'Started.'),
			prompt(1, 'Agent "worker" (agent_id: a1) has finished. Use read_agent to read its result.'),
			text(1, 'It finished.'),
		])]);

		expect(turns).toHaveLength(1);
		expect(turns[0].prompt).toBe('start a worker');
		expect(turns[0].requestId).toBe('req-1');
	});
	it('gives the turns of each log in order, joining text and keeping tool cards as tool parts', () => {
		const first = log('r1', [
			prompt(1, 'read it'),
			text(1, 'Let me '),
			text(1, 'look.'),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read a', kind: 'read', status: 'pending' } },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
			text(1, 'Done.'),
			{ at: 1, turn: 1, type: 'end', stopReason: 'end_turn' },
			prompt(2, 'again'),
			text(2, 'ok'),
		]);
		const second = log('r2', [prompt(1, 'in a new run'), text(1, 'sure')]);

		const { turns, missing } = historyOf([first, second]);

		expect(missing).toBe(false);
		expect(turns.map(turn => turn.prompt)).toEqual(['read it', 'again', 'in a new run']);
		expect(turns[0].parts).toEqual([
			{ kind: 'markdown', text: 'Let me look.' },
			{ kind: 'tool', card: expect.objectContaining({ id: 't1', title: 'Read a', status: 'completed' }) },
			{ kind: 'markdown', text: 'Done.' },
		]);
		expect(turns[2].parts).toEqual([{ kind: 'markdown', text: 'sure' }]);
	});

	it('a turn carries the requestId of its prompt', () => {
		const { turns } = historyOf([log('r1', [promptWithId(1, 'hi', 'req-1'), text(1, 'a'), prompt(2, 'no id')])]);

		expect(turns.map(turn => turn.requestId)).toEqual(['req-1', undefined]);
	});

	it('shows a log with an edit entry as it shows one without', () => {
		const entries: RunLogEntryWire[] = [
			prompt(1, 'edit it'),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' } },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Terminal', kind: 'execute', status: 'pending' }, clientTool: 'run_in_terminal' },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' } },
		];
		const edit: RunLogEntryWire = { at: 1, turn: 1, type: 'edit', edit: { toolCallId: 'e1', path: '/a', before: 'x', after: 'y' } };

		const withEdit = historyOf([log('r1', [entries[0], entries[1], edit, ...entries.slice(2)])]);

		const without = historyOf([log('r1', entries)]);

		// The edit entry turns the edited call into an edit part; nothing else changes.
		expect(without.turns[0].parts.map(part => part.kind)).toEqual(['tool', 'tool']);
		expect(withEdit.turns[0].parts.map(part => part.kind)).toEqual(['edit', 'tool']);
		expect(withEdit.turns[0].parts.map(part => 'card' in part ? part.card : undefined)).toEqual(without.turns[0].parts.map(part => 'card' in part ? part.card : undefined));
	});

	it('a client terminal call keeps its command and output', () => {
		const labelled = (update: Record<string, unknown>): RunLogEntryWire => ({ at: 1, turn: 1, type: 'update', clientTool: 'run_in_terminal', update });
		const { turns } = historyOf([log('r1', [
			prompt(1, 'ping'),
			labelled({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'mcp__hub__run_in_terminal', kind: 'other', status: 'pending', content: [] }),
			labelled({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput: { command: 'ping -n 3 127.0.0.1', mode: 'sync' } }),
			labelled({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '\nPinging 127.0.0.1\nReply from 127.0.0.1' } }] }),
		])]);

		expect(turns[0].parts).toEqual([{ kind: 'tool', card: expect.objectContaining({ id: 'c1', clientTool: 'run_in_terminal', status: 'completed', input: { command: 'ping -n 3 127.0.0.1', mode: 'sync' }, output: expect.stringContaining('Reply from') }) }]);
	});

	describe('an edited call', () => {
		const entries: RunLogEntryWire[] = [
			prompt(1, 'edit it'),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit notes.txt', kind: 'edit', status: 'pending' } },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', content: [{ type: 'diff', path: '/w/notes.txt', oldText: 'a', newText: 'b' }] } },
			{ at: 1, turn: 1, type: 'edit', edit: { toolCallId: 'e1', path: '/w/notes.txt', before: 'a', after: 'b' } },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', rawOutput: 'ok' } },
		];

		it('becomes an edit part with its edit ids', () => {
			const { turns } = historyOf([log('r1', entries)], { e1: [{ path: '/w/notes.txt', editId: 'id1' }] });

			expect(turns[0].parts).toEqual([{ kind: 'edit', card: expect.objectContaining({ id: 'e1', status: 'completed' }), files: [{ path: '/w/notes.txt', editId: 'id1' }] }]);
		});

		it('without a stored id keeps its files and no id', () => {
			const { turns } = historyOf([log('r1', entries)]);

			expect(turns[0].parts).toEqual([{ kind: 'edit', card: expect.objectContaining({ id: 'e1' }), files: [{ path: '/w/notes.txt' }] }]);
		});
	});

	it('a turn with a child rebuilds the card and its nested steps', () => {
		const inChild = (event: RunEventWire): RunLogEntryWire => ({ at: 1, turn: 1, type: 'child', agentId: 'A', toolCallId: 'T', event });
		const { turns } = historyOf([log('r1', [
			prompt(1, 'delegate'),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending', rawInput: { name: 'worker', description: 'Count', prompt: 'p' } }, subagent: { name: 'worker', model: 'claude/sonnet' } },
			inChild({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r', title: 'Read a', kind: 'read', status: 'pending' } }),
			inChild({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child text' } } }),
			inChild({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'completed' } }),
			inChild({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' } }),
			inChild({ type: 'edit', edit: { toolCallId: 'e1', path: '/w/a.txt', before: 'a', after: 'b' } }),
			inChild({ type: 'end', stopReason: 'end_turn' }),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'T', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] }, subagent: { name: 'worker', model: 'claude/sonnet' } },
			text(1, 'All done.'),
		])], { 'A:e1': [{ path: '/w/a.txt', editId: 'id1' }] });

		expect(turns[0].parts).toEqual([
			{ kind: 'tool', card: expect.objectContaining({ id: 'T', status: 'completed', output: 'done', subagent: { name: 'worker', model: 'claude/sonnet' } }) },
			{ kind: 'tool', card: expect.objectContaining({ id: 'A:r', parentToolCallId: 'T', status: 'completed' }) },
			{ kind: 'edit', card: expect.objectContaining({ id: 'A:e1', parentToolCallId: 'T' }), files: [{ path: '/w/a.txt', editId: 'id1' }] },
			{ kind: 'markdown', text: 'All done.' },
		]);
	});

	it('a task card marked as a subagent on a later update becomes a subagent card and keeps its nested children', () => {
		const { turns } = historyOf([log('r1', [
			prompt(1, 'delegate'),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending' } },
			{ at: 1, turn: 1, type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a', kind: 'read', status: 'completed' } } },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'T', status: 'completed', rawInput: { name: 'worker', description: 'Count', prompt: 'p' }, content: [{ type: 'content', content: { type: 'text', text: 'done' } }] }, subagent: { name: 'worker', model: 'claude/sonnet' } },
		])]);

		const parts = turns[0].parts.map(part => toolPartOf((part as { card: ToolCard }).card, { history: true }));
		expect(parts[0].toolSpecificData).toMatchObject({ agentName: 'worker', description: 'Count', result: 'done', modelName: 'claude/sonnet' });
		expect(parts[1]).toMatchObject({ toolCallId: 'A:x', subAgentInvocationId: parts[0].toolCallId });
	});

	it('a native child in history nests under its Agent call', () => {
		const { turns } = historyOf([log('r1', [
			prompt(1, 'go'),
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'agent1', title: 'Task', kind: 'think', status: 'pending' }, subagent: { name: 'Count' } },
			{ at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read', kind: 'read', status: 'pending' }, parentToolCallId: 'agent1' },
		])]);

		expect(turns[0].parts.map(part => 'card' in part ? [part.card.id, part.card.parentToolCallId] : undefined)).toEqual([['agent1', undefined], ['r1', 'agent1']]);
	});

	it('the children of earlier runs are known by name to a read_agent of a later one', () => {
		const { turns } = historyOf([
			log('r1', [prompt(1, 'go'), { at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'T', title: 'task', kind: 'other', status: 'pending' }, subagent: { name: 'worker' } }, { at: 1, turn: 1, type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read', status: 'pending' } } }]),
			log('r2', [prompt(1, 'again'), { at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r', title: 'mcp__hub__read_agent', kind: 'other', status: 'pending', rawInput: { agent_id: 'A' } }, hubTool: 'read_agent' }]),
		]);

		expect(turns[1].parts[0]).toMatchObject({ kind: 'tool', card: { title: 'Read agent `worker`' } });
	});

	it('leaves thinking out', () => {
		const { turns } = historyOf([log('r1', [prompt(1, 'q'), { at: 1, turn: 1, type: 'update', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } } }, text(1, 'a')])]);

		expect(turns[0].parts).toEqual([{ kind: 'markdown', text: 'a' }]);
	});

	it('marks a missing log and keeps the turns of the others', () => {
		const { turns, missing } = historyOf([undefined, log('r2', [prompt(1, 'q'), text(1, 'a')])]);

		expect(missing).toBe(true);
		expect(turns).toHaveLength(1);
	});
});
