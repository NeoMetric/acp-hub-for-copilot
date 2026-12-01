/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { RunRenderer, type RunSurface, type ToolCard } from '../../../src/hosts/vscode/agentRuns/render';

function surface(): { calls: Array<[string, unknown, ...unknown[]]>; surface: RunSurface } {
	const calls: Array<[string, unknown, ...unknown[]]> = [];
	return {
		calls,
		surface: {
			markdown: text => { calls.push(['markdown', text]); },
			thinking: text => { calls.push(['thinking', text]); },
			toolCard: (card, first) => { calls.push(['toolCard', card, first]); },
			plan: entries => { calls.push(['plan', entries]); },
		},
	};
}

describe('RunRenderer', () => {
	it('passes text and thinking chunks in order', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s);

		renderer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
		renderer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } });
		renderer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } });

		expect(calls).toEqual([['thinking', 'hmm'], ['markdown', 'Hello'], ['markdown', ' world']]);
	});

	it('creates a card on tool_call and updates the same card object', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s);

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read a.txt', kind: 'read', status: 'pending' });
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' });
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'Read a.txt (done)', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'one' } }, { type: 'content', content: { type: 'text', text: 'two' } }] });

		const cards = calls.map(call => call[1] as ToolCard);
		expect(calls.map(call => call[2])).toEqual([true, false, false]);
		expect(cards[1]).toBe(cards[0]);
		expect(cards[2]).toBe(cards[0]);
		expect(cards[0]).toMatchObject({ id: 't1', title: 'Read a.txt (done)', kind: 'read', status: 'completed', output: 'one\ntwo' });
	});

	it('keeps the latest raw input and the client tool of a card', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s);

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Terminal', kind: 'other' }, 'run_in_terminal');
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', rawInput: { command: 'ls' } }, 'run_in_terminal');

		expect(calls[0][1]).toMatchObject({ clientTool: 'run_in_terminal', input: { command: 'ls' } });
	});

	it('defaults the kind and status of a card', () => {
		const { calls, surface: s } = surface();

		new RunRenderer(s).update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'x' });

		expect(calls[0][1]).toMatchObject({ kind: 'other', status: 'pending' });
	});

	it('creates a card for an update of an unknown id', () => {
		const { calls, surface: s } = surface();

		new RunRenderer(s).update({ sessionUpdate: 'tool_call_update', toolCallId: 'zz', status: 'failed' });

		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual(['toolCard', expect.objectContaining({ id: 'zz', status: 'failed' }), true]);
	});

	it('maps a plan', () => {
		const { calls, surface: s } = surface();

		new RunRenderer(s).update({ sessionUpdate: 'plan', entries: [{ content: 'a', status: 'pending' }] });

		expect(calls).toEqual([['plan', [{ content: 'a', status: 'pending' }]]]);
	});

	it('live: a client tool call draws no card', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s, { live: true });

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Terminal', kind: 'execute', status: 'pending' }, 'run_in_terminal');
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }, 'run_in_terminal');

		expect(calls).toEqual([]);
	});

	it('live: an edit card waits and is dropped when the call edited', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s, { live: true });

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' });
		renderer.edited('e1');
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' });

		expect(calls).toEqual([]);
	});

	it('live: an edit card with no edit is drawn once when it ends', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s, { live: true });

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' });
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'in_progress' });
		expect(calls).toEqual([]);
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'failed' });

		expect(calls).toEqual([['toolCard', expect.objectContaining({ id: 'e1', title: 'Edit a', status: 'failed' }), true]]);
	});

	it('live: finish draws a held edit card once, in its last state, and skips an edited one', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s, { live: true });

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' });
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'in_progress' });
		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'e2', title: 'Edit b', kind: 'edit', status: 'pending' });
		renderer.edited('e2');
		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'e3', title: 'Edit c', kind: 'edit', status: 'pending' });
		renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e3', status: 'failed' });
		expect(calls).toHaveLength(1);

		renderer.finish();
		renderer.finish();

		expect(calls.map(call => [call[0], (call[1] as ToolCard).id, (call[1] as ToolCard).status, call[2]])).toEqual([
			['toolCard', 'e3', 'failed', true],
			['toolCard', 'e1', 'in_progress', true],
		]);
	});

	it('live: other cards are drawn as they come', () => {
		const { calls, surface: s } = surface();

		new RunRenderer(s, { live: true }).update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read a', kind: 'read', status: 'pending' });

		expect(calls).toEqual([['toolCard', expect.objectContaining({ id: 't1' }), true]]);
	});

	it('history: client tool and edit cards are drawn as before', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s);

		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Terminal', kind: 'execute', status: 'pending' }, 'run_in_terminal');
		renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a', kind: 'edit', status: 'pending' });
		renderer.edited('e1');

		expect(calls.map(call => [call[0], (call[1] as ToolCard).id, call[2]])).toEqual([['toolCard', 't1', true], ['toolCard', 'e1', true]]);
	});

	it('ignores usage and unknown updates', () => {
		const { calls, surface: s } = surface();
		const renderer = new RunRenderer(s);

		renderer.update({ sessionUpdate: 'usage_update', used: 3 });
		renderer.update({ sessionUpdate: 'available_commands_update' });
		renderer.update({ sessionUpdate: 'something_new' });

		expect(calls).toEqual([]);
	});
});
