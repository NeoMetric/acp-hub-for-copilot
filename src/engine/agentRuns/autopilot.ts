/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef } from '../model/chat';
import type { AgentMode } from './turnPolicy';

/** The hidden hub tool an agent calls to say the whole task is done. */
export const TASK_COMPLETE = 'task_complete';

export const TASK_COMPLETE_TOOL: ToolDef = {
	name: TASK_COMPLETE,
	description: 'Call this once the whole task is done and verified, after a short text summary of what you did. Do not call it while steps remain, after an error you have not resolved, or with changes you have not checked.',
	inputSchema: {
		type: 'object',
		properties: { summary: { type: 'string', description: 'A short summary of what was done.' } },
	},
};

/** How many times one user turn may be nudged. */
export const MAX_NUDGES = 10;

export const NUDGE_TEXT = 'The task is not marked complete yet. Do not repeat your previous answer; continue from where you stopped. If you were planning, start doing the work. Decide open questions yourself instead of asking, and work around errors. When the task is truly done, write a short summary and call task_complete.';

export const NUDGE_NOTICE = 'Autopilot: the task is not marked complete; continuing.';

/** The stop reasons that mean the agent stopped on its own rather than being stopped. */
const NUDGED_STOP_REASONS = ['end_turn', 'max_tokens', 'max_turn_requests'];

export interface AutopilotState {
	readonly mode: AgentMode;
	readonly isChild: boolean;
	readonly completed: boolean;
	readonly stopReason: string;
	/** Nudges sent in this turn so far. */
	readonly nudges: number;
	/** Tool calls the agent made since the last follow-up prompt. */
	readonly toolCallsSinceNudge: number;
}

/** Whether an agent that stopped should be told to go on: only when it is working and the last nudge made it act. */
export function shouldNudge(state: AutopilotState): boolean {
	return state.mode === 'autopilot'
		&& !state.isChild
		&& !state.completed
		&& NUDGED_STOP_REASONS.includes(state.stopReason)
		&& state.nudges < MAX_NUDGES
		&& (state.nudges === 0 || state.toolCallsSinceNudge > 0);
}
