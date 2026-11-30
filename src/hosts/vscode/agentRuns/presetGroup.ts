/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as vscode from 'vscode';

export const PRESET_GROUP = 'preset';

/** The preset option group of a chat that has chosen: only that preset, locked. */
export function lockedPresetGroup(id: string, name: string): vscode.ChatSessionProviderOptionGroup {
	const item = { id, name, locked: true };
	return { id: PRESET_GROUP, name: 'Tools', description: 'Which tools the agent may use', items: [item], selected: item };
}
