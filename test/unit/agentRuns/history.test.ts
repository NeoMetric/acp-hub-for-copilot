/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { historyOf } from '../../../src/hosts/vscode/agentRuns/history';
import type { RunLogEntryWire, RunLogWire } from '../../../src/hosts/http/wire';

function text(turn: number, value: string): RunLogEntryWire {
	return { at: 1, turn, type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } };
}

function prompt(turn: number, value: string): RunLogEntryWire {
	return { at: 1, turn, type: 'prompt', prompt: [{ type: 'text', text: value }] };
}

function log(runId: string, entries: RunLogEntryWire[]): RunLogWire {
	return { runId, agent: 'claude', model: 'claude/sonnet', preset: 'agent-tools', entries };
}

describe('historyOf', () => {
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
