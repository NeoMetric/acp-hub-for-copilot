/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Whether tools wait for the user's approval. */
export type ApprovalLevel = 'manual' | 'allowAll';

/** Whether the agent stops after each turn or keeps working until the task is done. */
export type AgentMode = 'interactive' | 'autopilot';
