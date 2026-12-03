import { describe, expect, it } from 'vitest';
import { NativeSessionUpdates } from '../../../src/engine/agentRuns/nativeSessionUpdates';

describe('native ACP subagent sessions', () => {
	it('routes the unified subagent_update lifecycle emitted by Codex ACP 2.13', () => {
		const updates = new NativeSessionUpdates();
		const [spawn] = updates.route({ sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child', capabilities: {}, title: 'Test' } });
		expect(spawn).toMatchObject({ sessionId: 'root', update: { sessionUpdate: 'tool_call', title: 'Test', status: 'in_progress', subagent: { name: 'Test' } } });
		expect(updates.route({ sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' } } })).toEqual([]);
		expect(updates.route({ sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } })[0]).toMatchObject({ sessionId: 'root', update: { parentToolCallId: spawn.update.toolCallId } });
		expect(updates.route({ sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'idle', stopReason: 'end_turn' } } })[0]).toMatchObject({ update: { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: spawn.update.toolCallId } });
	});
	it('keeps a subagent running until its session ends, routing its text and permissions', () => {
		const updates = new NativeSessionUpdates();
		const [spawn] = updates.route({ sessionId: 'root', update: { sessionUpdate: '_subagent_update', subagentSessionId: 'child', name: 'worker', task: 'Look around' } });
		expect(spawn).toMatchObject({ sessionId: 'root', update: { sessionUpdate: 'tool_call', status: 'in_progress', subagent: { name: 'worker' }, rawInput: { prompt: 'Look around' } } });
		const id = spawn.update.toolCallId;
		expect(updates.route({ sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } })).toEqual([
			{ sessionId: 'root', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' }, parentToolCallId: id } },
		]);
		expect(updates.permission({ sessionId: 'child', toolCall: { toolCallId: 'inner' }, options: [] })).toMatchObject({ sessionId: 'root', toolCall: { toolCallId: 'inner', parentToolCallId: id } });
		expect(updates.route({ sessionId: 'root', update: { sessionUpdate: '_subagent_update', subagentSessionId: 'child', state: 'completed' } })).toEqual([
			{ sessionId: 'root', update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' } },
		]);
	});

	it('routes nested sessions and forgets them when the root closes', () => {
		const updates = new NativeSessionUpdates();
		const [first] = updates.route({ sessionId: 'root', update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', name: 'one' } });
		const [second] = updates.route({ sessionId: 'child', update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'nested', name: 'two' } });
		expect(second).toMatchObject({ sessionId: 'root', update: { parentToolCallId: first.update.toolCallId } });
		expect(updates.route({ sessionId: 'nested', update: { sessionUpdate: 'agent_thought_chunk' } })[0]).toMatchObject({ sessionId: 'root', update: { parentToolCallId: second.update.toolCallId } });
		updates.forget('root');
		const notification = { sessionId: 'nested', update: { sessionUpdate: 'agent_message_chunk' } };
		expect(updates.route(notification)).toEqual([notification]);
	});

	it('distinguishes a failed child from a successful one', () => {
		const updates = new NativeSessionUpdates();
		updates.route({ sessionId: 'root', update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', name: 'worker' } });
		expect(updates.route({ sessionId: 'root', update: { sessionUpdate: 'subagent_state_update', subagentSessionId: 'child', state: 'failed' } })[0].update).toMatchObject({ status: 'failed' });
	});

	it('adopts a child under a call the agent made itself', () => {
		const updates = new NativeSessionUpdates();
		updates.adopt('child', 'root', 'inv-1');
		expect(updates.route({ sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk' } })).toEqual([
			{ sessionId: 'root', update: { sessionUpdate: 'agent_message_chunk', parentToolCallId: 'inv-1' } },
		]);
		expect(updates.childrenOf('root')).toEqual(['child']);
		updates.forget('root');
		expect(updates.childrenOf('root')).toEqual([]);
	});
});
