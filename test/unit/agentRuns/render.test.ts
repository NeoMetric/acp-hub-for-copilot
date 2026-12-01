/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { RunRenderer, unwrapChild, type RunSurface, type ToolCard } from '../../../src/hosts/vscode/agentRuns/render';
import { toolPartOf } from '../../../src/hosts/vscode/agentRuns/parts';
import type { RunEventWire } from '../../../src/hosts/http/wire';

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

	describe('subagents', () => {
		const taskInput = { name: 'worker', description: 'Count files', prompt: 'List src', mode: 'sync' };

		it('a task call becomes a subagent card with its result', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s, { live: true });

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending', rawInput: taskInput }, undefined, { subagent: { name: 'worker', model: 'claude/sonnet' } });
			renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'T', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '12 files' } }] }, undefined, { subagent: { name: 'worker', model: 'claude/sonnet' } });

			const card = calls.at(-1)![1] as ToolCard;
			expect(card).toMatchObject({ id: 'T', status: 'completed', output: '12 files', subagent: { name: 'worker', model: 'claude/sonnet' } });
			expect(card.parentToolCallId).toBeUndefined();
		});

		it('a task card marked as a subagent on a later update becomes a subagent card and keeps its nested children', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s, { live: true });

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending' });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'T', taskCardId: 'T' } });
			renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'T', rawInput: taskInput }, undefined, { subagent: { name: 'worker', model: 'claude/sonnet' } });

			const parts = calls.map(call => toolPartOf(call[1] as ToolCard));
			const last = parts.at(-1)!;
			expect(last.toolCallId).toBe('T');
			expect(last.toolSpecificData).toMatchObject({ agentName: 'worker', description: 'Count files', modelName: 'claude/sonnet' });
			expect(parts[1]).toMatchObject({ toolCallId: 'A:x', subAgentInvocationId: last.toolCallId });
		});

		it('a child\'s tool call nests under its task card, in its own id space, and its text is not drawn', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s, { live: true });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'worker' } });

			renderer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'thinking aloud' } }, undefined, { child: { agentId: 'A', toolCallId: 'T' } });
			renderer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } }, undefined, { child: { agentId: 'A', toolCallId: 'T' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'Read a', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'T' } });

			expect(calls.map(call => call[0])).toEqual(['toolCard', 'toolCard']);
			expect(calls[1][1]).toMatchObject({ id: 'A:T', parentToolCallId: 'T' });
			expect(calls[0][1]).toMatchObject({ id: 'T' });
		});

		it('a native Agent call and its children nest the same way, and a grandchild nests under the root', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s, { live: true });

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'agent1', title: 'Task', kind: 'think', status: 'pending' }, undefined, { subagent: { name: 'Count files' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read', kind: 'read', status: 'pending' }, undefined, { parentToolCallId: 'agent1' });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'inner', title: 'Task', kind: 'think', status: 'pending' }, undefined, { parentToolCallId: 'agent1', subagent: { name: 'inner' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'r2', title: 'Read', kind: 'read', status: 'pending' }, undefined, { parentToolCallId: 'inner' });

			expect(calls.map(call => [(call[1] as ToolCard).id, (call[1] as ToolCard).parentToolCallId])).toEqual([['agent1', undefined], ['r1', 'agent1'], ['inner', 'agent1'], ['r2', 'agent1']]);
		});

		it('two children in one turn keep their steps apart, even with equal call ids', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T1', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'one' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T2', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'two' } });

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'T1' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read b', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'B', toolCallId: 'T2' } });

			const steps = calls.slice(2).map(call => call[1] as ToolCard);
			expect(steps.map(card => [card.id, card.parentToolCallId, card.title])).toEqual([['A:x', 'T1', 'Read a'], ['B:x', 'T2', 'Read b']]);
		});

		it('a child\'s client tool call draws no card live, and nests in history', () => {
			const live = surface();
			new RunRenderer(live.surface, { live: true }).update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Terminal', kind: 'execute', status: 'pending' }, 'run_in_terminal', { child: { agentId: 'A', toolCallId: 'T' } });
			const history = surface();
			new RunRenderer(history.surface).update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Terminal', kind: 'execute', status: 'pending' }, 'run_in_terminal', { child: { agentId: 'A', toolCallId: 'T' } });

			expect(live.calls).toEqual([]);
			expect(history.calls[0][1]).toMatchObject({ id: 'A:c', parentToolCallId: 'T', clientTool: 'run_in_terminal' });
		});

		it('a child that arrives with no task call id is drawn at the top level', () => {
			const { calls, surface: s } = surface();

			new RunRenderer(s).update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A' } });

			expect(calls[0][1]).toMatchObject({ id: 'A:x' });
			expect((calls[0][1] as ToolCard).parentToolCallId).toBeUndefined();
		});

		it('titles the other subagent tools with the name of the child, falling back to its id', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'worker' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'T' } });

			const call = (id: string, name: string, rawInput: unknown): ToolCard => {
				renderer.update({ sessionUpdate: 'tool_call', toolCallId: id, title: `mcp__hub__${name}`, kind: 'other', status: 'pending', rawInput }, undefined, { hubTool: name });
				return calls.at(-1)![1] as ToolCard;
			};

			expect(call('r', 'read_agent', { agent_id: 'A' }).title).toBe('Read agent `worker`');
			expect(call('w', 'write_agent', { agent_id: 'A', message: 'go' }).title).toBe('Message to `worker`');
			expect(call('s', 'stop_agent', { agent_id: 'A' }).title).toBe('Stop `worker`');
			expect(call('l', 'list_agents', {}).title).toBe('List agents');
			expect(call('r2', 'read_agent', { agent_id: 'zzz' }).title).toBe('Read agent `zzz`');
		});

		it('learns a background child\'s name from the task result', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'mcp__hub__task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'bg' } });
			renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'T', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Agent started in background with agent_id: run-7.' } }] }, undefined, { subagent: { name: 'bg' } });

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'mcp__hub__read_agent', kind: 'other', status: 'pending', rawInput: { agent_id: 'run-7' } }, undefined, { hubTool: 'read_agent' });

			expect((calls.at(-1)![1] as ToolCard).title).toBe('Read agent `bg`');
		});

		it('a grandchild is named after its own task, not its grandparent\'s', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);
			const read = (agent: string): string => {
				renderer.update({ sessionUpdate: 'tool_call', toolCallId: `r-${agent}`, title: 'read', kind: 'other', status: 'pending', rawInput: { agent_id: agent } }, undefined, { hubTool: 'read_agent' });
				return (calls.at(-1)![1] as ToolCard).title;
			};
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'worker' } });
			// The child A starts its own task call T2, which starts B; B's events arrive wrapped twice.
			const tree = (event: RunEventWire): ReturnType<typeof unwrapChild> => unwrapChild({ type: 'child', agentId: 'A', toolCallId: 'T', event });
			const a = tree({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'T2', title: 'task', kind: 'other', status: 'pending' }, subagent: { name: 'scout' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T2', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'scout' }, child: a.child! });
			const b = unwrapChild({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'child', agentId: 'B', toolCallId: 'T2', event: { type: 'end', stopReason: 'end_turn' } } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read', status: 'pending' }, undefined, { child: b.child! });

			expect(read('A')).toBe('Read agent `worker`');
			expect(read('B')).toBe('Read agent `scout`');
		});

		it('unwrapChild names the run of the innermost wrapper, the top call that holds the tree, and the call that started the run', () => {
			const end: RunEventWire = { type: 'end', stopReason: 'end_turn' };

			expect(unwrapChild({ type: 'child', agentId: 'A', toolCallId: 'T', event: end }).child).toEqual({ agentId: 'A', toolCallId: 'T', taskCardId: 'T' });
			expect(unwrapChild({ type: 'child', agentId: 'A', toolCallId: 'T', event: { type: 'child', agentId: 'B', toolCallId: 'T2', event: end } }).child).toEqual({ agentId: 'B', toolCallId: 'T', taskCardId: 'A:T2' });
			expect(unwrapChild(end)).toEqual({ event: end });
		});

		it('a name already known is not overwritten', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'first' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'U', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'second' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'T', taskCardId: 'T' } });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'y', title: 'Read', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'U', taskCardId: 'U' } });

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'read', kind: 'other', status: 'pending', rawInput: { agent_id: 'A' } }, undefined, { hubTool: 'read_agent' });

			expect((calls.at(-1)![1] as ToolCard).title).toBe('Read agent `first`');
		});

		it('a card whose title mentions read_agent keeps its title', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Read src/engine/agentRuns/read_agent.ts', kind: 'read', status: 'pending' });
			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'rg "stop_agent" src', kind: 'execute', status: 'pending', rawInput: { agent_id: 'x' } });

			expect(calls.map(call => (call[1] as ToolCard).title)).toEqual(['Read src/engine/agentRuns/read_agent.ts', 'rg "stop_agent" src']);
		});

		it('a family card is titled from hubTool, even when a later update names no title', () => {
			const { calls, surface: s } = surface();
			const renderer = new RunRenderer(s);

			renderer.update({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'whatever the agent calls it', kind: 'other', status: 'pending' }, undefined, { hubTool: 'stop_agent' });
			renderer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'r', rawInput: { agent_id: 'run-9' } }, undefined, { hubTool: 'stop_agent' });

			expect((calls.at(-1)![1] as ToolCard).title).toBe('Stop `run-9`');
		});

		it('children seen in one renderer are known to another that shares the names', () => {
			const names = new Map<string, string>();
			const first = surface();
			const earlier = new RunRenderer(first.surface, { live: true, agentNames: names });
			earlier.update({ sessionUpdate: 'tool_call', toolCallId: 'T', title: 'task', kind: 'other', status: 'pending' }, undefined, { subagent: { name: 'worker' } });
			earlier.update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read', status: 'pending' }, undefined, { child: { agentId: 'A', toolCallId: 'T' } });
			const second = surface();

			new RunRenderer(second.surface, { live: true, agentNames: names }).update({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'mcp__hub__read_agent', kind: 'other', status: 'pending', rawInput: { agent_id: 'A' } }, undefined, { hubTool: 'read_agent' });

			expect((second.calls[0][1] as ToolCard).title).toBe('Read agent `worker`');
		});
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
