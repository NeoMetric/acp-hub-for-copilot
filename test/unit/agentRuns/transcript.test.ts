/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { transcriptOf } from '../../../src/hosts/vscode/agentRuns/transcript';
import type { RunLogWire } from '../../../src/hosts/http/wire';

const HEADER = 'This conversation continues from an earlier session. What was said so far:';

function log(runId: string, turns: Array<[string, string]>): RunLogWire {
	return {
		runId, agent: 'a', model: 'a/m', preset: 'agent-tools',
		entries: turns.flatMap(([prompt, answer], index) => [
			{ at: 1, turn: index + 1, type: 'prompt' as const, prompt: [{ type: 'text' as const, text: prompt }] },
			{ at: 2, turn: index + 1, type: 'update' as const, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.slice(0, 2) } } },
			{ at: 3, turn: index + 1, type: 'update' as const, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.slice(2) } } },
			{ at: 4, turn: index + 1, type: 'end' as const, stopReason: 'end_turn' },
		]),
	};
}

describe('transcriptOf', () => {
	it('a later prompt entry in a turn does not replace the turn\'s prompt', () => {
		const entries = [
			{ at: 1, turn: 1, type: 'prompt' as const, prompt: [{ type: 'text' as const, text: 'start a worker' }] },
			{ at: 2, turn: 1, type: 'update' as const, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started.' } } },
			{ at: 3, turn: 1, type: 'prompt' as const, prompt: [{ type: 'text' as const, text: 'Agent "worker" has finished.' }] },
			{ at: 4, turn: 1, type: 'update' as const, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' It finished.' } } },
		];

		const text = transcriptOf([{ runId: 'r', agent: 'a', model: 'a/m', preset: 'agent-tools', entries }]);

		expect(text).toBe(`${HEADER}\n\nUser: start a worker\nAgent: Started. It finished.`);
	});

	it('is undefined when there are no turns', () => {
		expect(transcriptOf([])).toBeUndefined();
		expect(transcriptOf([{ runId: 'r', agent: 'a', model: 'm', preset: 'p', entries: [] }])).toBeUndefined();
	});

	it('writes one block per turn across logs, in order, after the header', () => {
		const text = transcriptOf([log('r1', [['one', 'first']]), log('r2', [['two', 'second']])]);

		expect(text).toBe(`${HEADER}\n\nUser: one\nAgent: first\n\nUser: two\nAgent: second`);
	});

	it('adds nothing for an edit entry', () => {
		const plain = log('r1', [['one', 'first']]);
		const withEdit: RunLogWire = { ...plain, entries: [plain.entries[0], { at: 2, turn: 1, type: 'edit', edit: { toolCallId: 'e1', path: '/a', before: null, after: 'x' } }, ...plain.entries.slice(1)] };

		expect(transcriptOf([withEdit])).toBe(transcriptOf([plain]));
	});

	it('caps at 40000 characters and drops the oldest turns first', () => {
		const big = 'x'.repeat(15_000);
		const text = transcriptOf([log('r1', [['oldest', big], ['middle', big], ['newest', big]])])!;

		expect(text.length).toBeLessThanOrEqual(40_000);
		expect(text).toContain('User: newest');
		expect(text).toContain('User: middle');
		expect(text).not.toContain('User: oldest');
	});
});
