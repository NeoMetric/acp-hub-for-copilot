/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { HubToolGroups, type HubToolGroup } from '../../../src/engine/agentRuns/hubToolGroups';

const groupOf = (id: string, names: readonly string[] = [`${id}_tool`]): HubToolGroup => ({
	id, label: id, required: false, names,
	toolsFor: () => [],
	call: () => Promise.resolve({ content: [] }),
});

describe('HubToolGroups', () => {
	it('registers in order and lists', () => {
		const groups = new HubToolGroups();
		const removeA = groups.register(groupOf('a'));
		groups.register(groupOf('b'));

		expect(groups.list().map(group => group.id)).toEqual(['a', 'b']);

		removeA();
		expect(groups.list().map(group => group.id)).toEqual(['b']);
	});

	it('refuses a duplicate id or a tool name another group has', () => {
		const groups = new HubToolGroups();
		groups.register(groupOf('a'));

		expect(() => groups.register(groupOf('a', ['other']))).toThrow();
		expect(() => groups.register(groupOf('c', ['a_tool']))).toThrow();
		expect(groups.list().map(group => group.id)).toEqual(['a']);
	});

	it('tells a listener when a group comes or goes', () => {
		const groups = new HubToolGroups();
		let changes = 0;
		const stop = groups.onDidChange(() => { changes++; });

		const remove = groups.register(groupOf('a'));
		remove();
		stop();
		groups.register(groupOf('b'));

		expect(changes).toBe(2);
	});
});
