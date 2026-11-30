/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { RunOptionsWire } from '../../../src/hosts/http/wire';
import { presetGroupsOf } from '../../../src/hosts/vscode/agentRuns/presetGroup';

const OPTIONS: RunOptionsWire = {
	presets: [{ id: 'agent-tools', name: 'Agent tools' }, { id: 'client-tools', name: 'Client tools' }],
	agents: [{ key: 'claude', displayName: 'Claude Agent', presets: ['agent-tools', 'client-tools'] }],
};

describe('the preset option group', () => {
	it('offers every preset, unlocked, with agent tools first chosen, to a new chat', () => {
		const [group] = presetGroupsOf(OPTIONS, undefined, undefined);

		expect(group.items.map(item => item.id)).toEqual(['agent-tools', 'client-tools']);
		expect(group.items.some(item => item.locked)).toBe(false);
		expect(group.selected?.id).toBe('agent-tools');
	});

	it('keeps the previous chat\'s choice for a new chat, but never its lock', () => {
		// What VS Code hands a new chat after the last one locked its preset.
		const [group] = presetGroupsOf(OPTIONS, undefined, 'client-tools');

		expect(group.items.map(item => item.id)).toEqual(['agent-tools', 'client-tools']);
		expect(group.items.some(item => item.locked)).toBe(false);
		expect(group.selected?.id).toBe('client-tools');
	});

	it('ignores a previous choice no agent offers any more', () => {
		const [group] = presetGroupsOf(OPTIONS, undefined, 'gone');

		expect(group.selected?.id).toBe('agent-tools');
	});

	it('shows only the chosen preset, locked, once a chat has one', () => {
		const [group] = presetGroupsOf(OPTIONS, 'client-tools', 'agent-tools');

		expect(group.items).toEqual([expect.objectContaining({ id: 'client-tools', name: 'Client tools', locked: true })]);
		expect(group.selected?.id).toBe('client-tools');
	});
});
