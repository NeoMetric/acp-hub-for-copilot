/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { RunEventWire, RunPermissionOptionWire } from '../../../src/hosts/http/wire';
import type { Message } from '../../../src/hosts/ahp/protocol';
import { promptOf } from '../../../src/hosts/ahp/promptOf';
import { TurnTranslator } from '../../../src/hosts/ahp/turns';

function translator(): { turn: TurnTranslator; actions: Array<Record<string, unknown>> } {
	const actions: Array<Record<string, unknown>> = [];
	const turn = new TurnTranslator('ahp-chat:/c', 't1', action => { actions.push(action as unknown as Record<string, unknown>); }, { reply: () => undefined });
	return { turn, actions };
}

const update = (fields: Record<string, unknown>): RunEventWire => ({ type: 'update', update: fields });
const text = (value: string): RunEventWire => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
const types = (actions: Array<Record<string, unknown>>): unknown[] => actions.map(action => action.type);

const OPTIONS: RunPermissionOptionWire[] = [
	{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
	{ optionId: 'always', name: 'Always', kind: 'allow_always' },
	{ optionId: 'no', name: 'Reject', kind: 'reject_once' },
];

const permission = (options = OPTIONS, toolCallId: string | null = 'call-1'): RunEventWire =>
	({ type: 'request', request: { kind: 'permission', id: 'req-1', title: 'Write a.txt', permissionKind: 'edit', ...(toolCallId === null ? {} : { toolCallId }), options } });

describe('AHP turn translation', () => {
	it('streams agent text into one markdown part', () => {
		const { turn, actions } = translator();
		turn.event(text('he'));
		turn.event(text('llo'));

		expect(types(actions)).toEqual(['chat/responsePart', 'chat/delta', 'chat/delta']);
		const part = (actions[0].part as { kind: string; id: string; content: string });
		expect(part).toMatchObject({ kind: 'markdown', content: '' });
		expect(actions.slice(1).map(action => [action.partId, action.content])).toEqual([[part.id, 'he'], [part.id, 'llo']]);
		expect(actions.every(action => action.turnId === 't1')).toBe(true);
	});

	it('opens a new markdown part after a tool call', () => {
		const { turn, actions } = translator();
		turn.event(text('a'));
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read', kind: 'read' }));
		turn.event(text('b'));

		expect(actions.filter(action => action.type === 'chat/responsePart')).toHaveLength(2);
	});

	it('streams thoughts as reasoning', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } }));
		turn.event(text('answer'));

		expect(types(actions)).toEqual(['chat/responsePart', 'chat/reasoning', 'chat/responsePart', 'chat/delta']);
		expect((actions[0].part as { kind: string }).kind).toBe('reasoning');
		expect(actions[1]).toMatchObject({ partId: (actions[0].part as { id: string }).id, content: 'hm' });
	});

	it('starts, readies and completes a tool call', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a.txt', kind: 'read', rawInput: { path: 'a.txt' } }));
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read a.txt', kind: 'read' }));
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'one' } }, { type: 'content', content: { type: 'text', text: 'two' } }] }));

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady', 'chat/toolCallComplete']);
		expect(actions[0]).toMatchObject({ turnId: 't1', toolCallId: 'x', toolName: 'Read a.txt', displayName: 'Read a.txt' });
		expect(actions[1]).toMatchObject({ invocationMessage: 'Read a.txt', toolInput: '{"path":"a.txt"}', confirmed: 'not-needed' });
		expect(actions[2].result).toEqual({ success: true, pastTenseMessage: 'Read a.txt', content: [{ type: 'text', text: 'onetwo' }] });
	});

	it('fails a tool call that failed', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Run', kind: 'execute' }));
		turn.event(update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'failed' }));

		expect((actions[2].result as { success: boolean }).success).toBe(false);
	});

	it('turns a permission request into a pending confirmation with mapped options', () => {
		const { turn, actions } = translator();
		turn.event(permission());

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady']);
		const ready = actions[1];
		expect(ready.confirmed).toBeUndefined();
		expect(ready).toMatchObject({ toolCallId: 'call-1', confirmationTitle: 'Write a.txt', invocationMessage: 'Write a.txt' });
		expect((ready.options as Array<{ id: string; kind: string; group: number }>).map(option => [option.id, option.kind])).toEqual([['allow', 'approve'], ['always', 'approve'], ['no', 'deny']]);
		const groups = (ready.options as Array<{ group: number }>).map(option => option.group);
		expect(new Set(groups).size).toBe(3);
		expect(turn.isPending('call-1')).toBe(true);
	});

	it('does not ready a tool call that is already waiting for confirmation', () => {
		const { turn, actions } = translator();
		turn.event(permission());
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Write a.txt', kind: 'edit' }));

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady']);
	});

	it('asks about a tool call that was already running', () => {
		const { turn, actions } = translator();
		turn.event(update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Write', kind: 'edit' }));
		turn.event(permission());

		expect(types(actions)).toEqual(['chat/toolCallStart', 'chat/toolCallReady', 'chat/toolCallReady']);
	});

	it('names a permission request without a tool call', () => {
		const { turn, actions } = translator();
		turn.event(permission(OPTIONS, null));

		expect(actions[0].toolCallId).toBe('permission-req-1');
	});

	it('answers the permission with the chosen option', () => {
		const { turn } = translator();
		turn.event(permission());

		expect(turn.confirm('call-1', 'always', true)).toEqual({ id: 'req-1', permission: { optionId: 'always' } });
		expect(turn.isPending('call-1')).toBe(false);
		expect(turn.confirm('call-1', 'allow', true)).toBeUndefined();
	});

	it('approves with the first allow option when none is chosen', () => {
		const { turn } = translator();
		turn.event(permission());

		expect(turn.confirm('call-1', undefined, true)).toEqual({ id: 'req-1', permission: { optionId: 'allow' } });
	});

	it('denies when the confirmation is not approved', () => {
		const { turn } = translator();
		turn.event(permission());
		expect(turn.confirm('call-1', undefined, false)).toEqual({ id: 'req-1', permission: { optionId: 'no' } });

		const other = translator().turn;
		other.event(permission(OPTIONS.slice(0, 2)));
		expect(other.confirm('call-1', undefined, false)).toEqual({ id: 'req-1', permission: { cancelled: true } });
	});

	it('ends the turn with turnComplete', () => {
		const { turn, actions } = translator();
		turn.event(text('x'));
		turn.event({ type: 'end', stopReason: 'end_turn' });
		turn.end();

		expect(types(actions).filter(type => type === 'chat/turnComplete')).toHaveLength(1);
		expect(actions.at(-1)).toMatchObject({ type: 'chat/turnComplete', turnId: 't1' });
		expect(typeof actions.at(-1)?.duration).toBe('number');
	});

	it('says nothing more once the turn was cancelled', () => {
		const { turn, actions } = translator();
		turn.cancel();
		turn.event(text('late'));
		turn.event({ type: 'end', stopReason: 'cancelled' });
		turn.end();

		expect(actions).toEqual([]);
	});

	it('no longer waits for a confirmation once the turn was cancelled or failed', () => {
		const cancelled = translator().turn;
		cancelled.event(permission());
		cancelled.cancel();
		expect(cancelled.isPending('call-1')).toBe(false);
		expect(cancelled.confirm('call-1', undefined, true)).toBeUndefined();

		const failed = translator().turn;
		failed.event(permission());
		failed.event({ type: 'error', message: 'boom' });
		expect(failed.isPending('call-1')).toBe(false);
		expect(failed.confirm('call-1', undefined, true)).toBeUndefined();
	});

	it('ends a failed turn with chat/error', () => {
		const { turn, actions } = translator();
		turn.event({ type: 'error', message: 'boom' });
		turn.end();

		expect(types(actions)).toEqual(['chat/error']);
		expect(actions[0]).toMatchObject({ turnId: 't1', part: { kind: 'error', error: { message: 'boom' } } });
	});
});

describe('AHP prompt', () => {
	it('turns a message and its attachments into content blocks', () => {
		const message = {
			text: 'look',
			origin: { kind: 'user' },
			attachments: [
				{ type: 'resource', label: 'a.ts', uri: 'file:///a.ts' },
				{ type: 'embeddedResource', label: 'n.txt', data: Buffer.from('note').toString('base64'), contentType: 'text/plain' },
				{ type: 'embeddedResource', label: 'p.png', data: 'AAAA', contentType: 'image/png' },
				{ type: 'simple', label: 'selection', modelRepresentation: 'lines 3-5 of a.ts' },
				{ type: 'simple', label: 'note' },
				{ type: 'annotations', label: 'x', resource: 'ahp-annotations:/1' },
			],
		} as unknown as Message;

		expect(promptOf(message)).toEqual([
			{ type: 'text', text: 'look' },
			{ type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' },
			{ type: 'resource', resource: { uri: 'n.txt', text: 'note', mimeType: 'text/plain' } },
			{ type: 'text', text: 'lines 3-5 of a.ts' },
			{ type: 'text', text: 'note' },
		]);
	});
});
