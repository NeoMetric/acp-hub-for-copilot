/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as vscode from 'vscode';
import type { RunOptionsWire } from '../../http/wire';

export const PRESET_GROUP = 'preset';

/** The name a preset is shown by, or its id when the options do not name it. */
export function presetName(options: RunOptionsWire | undefined, id: string): string {
	return options?.presets.find(preset => preset.id === id)?.name ?? id;
}

/**
 * The one option group. A chat that has chosen sees only its preset, locked. A new chat sees every
 * preset some agent offers, unlocked: VS Code hands it the previous chat's state, whose lock must not
 * carry over, so only that state's choice is kept, when it is still offered.
 */
export function presetGroupsOf(options: RunOptionsWire | undefined, chosen: string | undefined, previous: string | undefined): vscode.ChatSessionProviderOptionGroup[] {
	if (chosen) {
		return [lockedPresetGroup(chosen, presetName(options, chosen))];
	}
	const offered = options ? options.presets.filter(preset => options.agents.some(agent => agent.presets.includes(preset.id))) : [];
	const initial = offered.find(preset => preset.id === previous) ?? offered.find(preset => preset.id === 'agent-tools') ?? offered.find(preset => preset.id === 'client-tools') ?? offered[0];
	const items = offered.map(preset => ({ id: preset.id, name: preset.name, default: preset.id === initial?.id }));
	return [{ id: PRESET_GROUP, name: 'Tools', description: 'Which tools the agent may use', items, selected: items.find(item => item.default) }];
}

/** The preset option group of a chat that has chosen: only that preset, locked. */
export function lockedPresetGroup(id: string, name: string): vscode.ChatSessionProviderOptionGroup {
	const item = { id, name, locked: true };
	return { id: PRESET_GROUP, name: 'Tools', description: 'Which tools the agent may use', items: [item], selected: item };
}
