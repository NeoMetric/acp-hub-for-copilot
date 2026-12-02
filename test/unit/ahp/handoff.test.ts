/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { DEFAULT_HANDOFF_OPTIONS, readHandoffOptions, type HandoffOptions } from '../../../src/engine/agentRuns/handoffOptions';
import { handoffOf } from '../../../src/hosts/ahp/handoff';
import type { Turn } from '../../../src/hosts/ahp/protocol';

const FRAMING = 'The conversation so far in this chat, held with another assistant (oldest first):';
const LONG = 'x'.repeat(6000);

const turn = (user: string, reply: string, tool?: { name: string; input: string; result: string }): Turn => ({
	id: 't',
	message: { text: user, origin: { kind: 'user' } },
	responseParts: [
		...(tool ? [{ kind: 'toolCall', toolCall: { status: 'completed', toolCallId: 'c', toolName: tool.name, toolInput: tool.input, content: [{ type: 'text', text: tool.result }] } }] : []),
		{ kind: 'markdown', id: 'm', content: reply },
	],
	usage: undefined,
	state: 'complete',
} as unknown as Turn);

const full: HandoffOptions = DEFAULT_HANDOFF_OPTIONS;
const compact = (maxCharacters = 40_000): HandoffOptions => ({ ...DEFAULT_HANDOFF_OPTIONS, detail: 'compact', maxCharacters });

describe('handoffOf', () => {
	it('keeps tool inputs and results unclipped in full mode', () => {
		const text = handoffOf([turn('read it', 'done', { name: 'read', input: '{"path":"a"}', result: LONG })], full);
		expect(text).toBe([FRAMING, '<conversation_so_far>', `User: read it\n\nAssistant: done\n[tool call read: {"path":"a"}]\n[tool result: ${LONG}]`, '</conversation_so_far>'].join('\n'));
	});

	it('names the tools and omits results in compact mode', () => {
		const text = handoffOf([turn('read it', 'done', { name: 'read', input: '{}', result: 'secret' })], compact());
		expect(text).toContain('[called tools: read]');
		expect(text).toContain('[tool results omitted]');
		expect(text).not.toContain('secret');
	});

	it('drops the oldest entries past the budget and keeps the end of one that does not fit', () => {
		const text = handoffOf([turn('first question', 'first answer'), turn('second question', 'second answer')], compact(40));
		expect(text).not.toMatch(/first (question|answer)/);
		expect(text).toContain('…');
		expect(text).toContain('second answer');
	});

	it('says nothing when there is nothing to say', () => {
		expect(handoffOf([], full)).toBeUndefined();
	});
});

describe('readHandoffOptions', () => {
	it('reads the restored chat settings', () => {
		const settings: Record<string, unknown> = { 'resume.transcriptDetail': 'compact', 'resume.transcriptMaxCharacters': 100.7, 'resume.transcriptMaxToolResultCharacters': 5 };
		expect(readHandoffOptions(key => settings[key])).toEqual({ detail: 'compact', maxCharacters: 100, maxToolResultCharacters: 5 });
	});

	it('falls back on a missing or non-positive number and on an unknown detail', () => {
		const settings: Record<string, unknown> = { 'resume.transcriptDetail': 'verbose', 'resume.transcriptMaxCharacters': 0, 'resume.transcriptMaxToolResultCharacters': -3 };
		expect(readHandoffOptions(key => settings[key])).toEqual(DEFAULT_HANDOFF_OPTIONS);
		expect(readHandoffOptions(() => undefined)).toEqual({ detail: 'full', maxCharacters: 40000, maxToolResultCharacters: 4000 });
	});
});
