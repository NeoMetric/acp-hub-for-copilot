/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { RunItemStore } from '../../../src/hosts/vscode/agentRuns/itemStore';

function fakeState(): { get<T>(key: string, fallback: T): T; update(key: string, value: unknown): Thenable<void>; values: Map<string, unknown> } {
	const values = new Map<string, unknown>();
	return {
		values,
		get: <T>(key: string, fallback: T): T => values.has(key) ? values.get(key) as T : fallback,
		update: (key, value) => { values.set(key, JSON.parse(JSON.stringify(value))); return Promise.resolve(); },
	};
}

describe('RunItemStore', () => {
	it('adds, updates and appends runs, and a second store over the same state reads them back', async () => {
		const state = fakeState();
		const store = new RunItemStore(state);

		await store.add({ resource: 'acp-hub:/1', label: 'First', runs: [], created: 1 });
		await store.add({ resource: 'acp-hub:/2', label: 'Second', runs: [], created: 2 });
		await store.update('acp-hub:/1', { preset: 'agent-tools', agent: 'claude' });
		await store.appendRun('acp-hub:/1', 'run-a');
		await store.appendRun('acp-hub:/1', 'run-b');

		const reread = new RunItemStore(state);
		expect(reread.list().map(item => item.resource)).toEqual(['acp-hub:/1', 'acp-hub:/2']);
		expect(reread.get('acp-hub:/1')).toEqual({ resource: 'acp-hub:/1', label: 'First', preset: 'agent-tools', agent: 'claude', runs: ['run-a', 'run-b'], created: 1 });
		expect(reread.get('acp-hub:/nope')).toBeUndefined();
	});

	it('addEdit appends under the tool call id', async () => {
		const store = new RunItemStore(fakeState());
		await store.add({ resource: 'acp-hub:/1', label: 'First', runs: [], created: 1 });

		await store.addEdit('acp-hub:/1', 'e1', '/w/a.txt', 'id1');
		await store.addEdit('acp-hub:/1', 'e1', '/w/b.txt', 'id2');
		await store.addEdit('acp-hub:/1', 'e2', '/w/a.txt', 'id3');
		await store.addEdit('acp-hub:/none', 'e9', '/w/a.txt', 'id9');

		expect(store.get('acp-hub:/1')?.edits).toEqual({
			e1: [{ path: '/w/a.txt', editId: 'id1' }, { path: '/w/b.txt', editId: 'id2' }],
			e2: [{ path: '/w/a.txt', editId: 'id3' }],
		});
		expect(store.get('acp-hub:/none')).toBeUndefined();
	});

	it('ignores an update for an unknown item', async () => {
		const store = new RunItemStore(fakeState());

		await store.update('acp-hub:/x', { label: 'y' });
		await store.appendRun('acp-hub:/x', 'r');

		expect(store.list()).toEqual([]);
	});
});
