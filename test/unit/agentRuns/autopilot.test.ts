/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { MAX_NUDGES, shouldNudge } from '../../../src/engine/agentRuns/autopilot';

const FIRST = { mode: 'autopilot', isChild: false, completed: false, stopReason: 'end_turn', nudges: 0, toolCallsSinceNudge: 0 } as const;

describe('shouldNudge', () => {
	it('nudges an Autopilot turn that stopped without completing', () => {
		expect(shouldNudge(FIRST)).toBe(true);
	});

	it('never nudges an interactive turn, a child, or a completed task', () => {
		expect(shouldNudge({ ...FIRST, mode: 'interactive' })).toBe(false);
		expect(shouldNudge({ ...FIRST, isChild: true })).toBe(false);
		expect(shouldNudge({ ...FIRST, completed: true })).toBe(false);
	});

	it('nudges only the stop reasons that mean the agent gave up early', () => {
		for (const stopReason of ['end_turn', 'max_tokens', 'max_turn_requests']) {
			expect(shouldNudge({ ...FIRST, stopReason })).toBe(true);
		}
		for (const stopReason of ['cancelled', 'refusal', 'other']) {
			expect(shouldNudge({ ...FIRST, stopReason })).toBe(false);
		}
	});

	it('stops at the limit', () => {
		expect(MAX_NUDGES).toBe(10);
		expect(shouldNudge({ ...FIRST, nudges: 10, toolCallsSinceNudge: 3 })).toBe(false);
		expect(shouldNudge({ ...FIRST, nudges: 9, toolCallsSinceNudge: 3 })).toBe(true);
	});

	it('nudges again only when the last nudge led to tool calls', () => {
		expect(shouldNudge({ ...FIRST, nudges: 1, toolCallsSinceNudge: 0 })).toBe(false);
		expect(shouldNudge({ ...FIRST, nudges: 1, toolCallsSinceNudge: 2 })).toBe(true);
	});
});
