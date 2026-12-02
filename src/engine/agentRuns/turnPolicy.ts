/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Whether tools wait for the user's approval. */
export type ApprovalLevel = 'manual' | 'allowAll';

/** Whether the agent stops after each turn or keeps working until the task is done. */
export type AgentMode = 'interactive' | 'autopilot';

/** What a turn is run under; read again whenever it matters, so a change mid-turn takes effect. */
export interface TurnPolicy {
	approval(): ApprovalLevel;
	mode(): AgentMode;
}

export const DEFAULT_POLICY: TurnPolicy = { approval: () => 'manual', mode: () => 'interactive' };
