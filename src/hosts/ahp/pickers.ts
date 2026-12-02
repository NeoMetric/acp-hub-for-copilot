/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { PickerNames } from '../../core/clientFolders';
import type { AgentMode, ApprovalLevel } from '../../engine/agentRuns/turnPolicy';
import type { SessionConfigSchema } from './protocol';

export type { AgentMode, ApprovalLevel };

/** The picker names when no client has reported any. */
export const NEUTRAL_PICKERS: PickerNames = {
	approval: { key: 'approval', manual: 'manual', allowAll: 'allowAll' },
	mode: { key: 'agentMode', interactive: 'interactive', autopilot: 'autopilot' },
};

/** The two pickers as session config properties, under the given names. */
export function pickerProperties(names: PickerNames): SessionConfigSchema['properties'] {
	const { approval, mode } = names;
	return {
		[approval.key]: {
			type: 'string',
			title: 'Approvals',
			enum: [approval.manual, approval.allowAll],
			enumLabels: ['Manual', 'Allow all'],
			enumDescriptions: ['Asks before tools run, when the agent asks', 'Runs every tool without asking'],
			default: approval.allowAll,
			sessionMutable: true,
			chatMutable: true,
		},
		[mode.key]: {
			type: 'string',
			title: 'Mode',
			enum: [mode.interactive, mode.autopilot],
			enumLabels: ['Interactive', 'Autopilot'],
			enumDescriptions: ['Works with you turn by turn', 'Keeps working until the task is done'],
			default: mode.interactive,
			sessionMutable: true,
			chatMutable: true,
		},
	};
}

/** The chat's value, else the session's. Approval reads no value as Allow all and any unknown value as Manual; mode reads anything but Autopilot as Interactive. */
function chosen(key: string, chat: Record<string, unknown> | undefined, session: Record<string, unknown> | undefined): unknown {
	return chat && key in chat ? chat[key] : session?.[key];
}

export function approvalOf(names: PickerNames, chat: Record<string, unknown> | undefined, session: Record<string, unknown> | undefined): ApprovalLevel {
	const value = chosen(names.approval.key, chat, session);
	if (value === undefined) {
		return 'allowAll';
	}
	return value === names.approval.allowAll ? 'allowAll' : 'manual';
}

export function modeOf(names: PickerNames, chat: Record<string, unknown> | undefined, session: Record<string, unknown> | undefined): AgentMode {
	return chosen(names.mode.key, chat, session) === names.mode.autopilot ? 'autopilot' : 'interactive';
}
