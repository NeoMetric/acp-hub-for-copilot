/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import type { RunEditWire } from '../../../src/hosts/http/wire';
import { EditApplier, type EditPorts } from '../../../src/hosts/vscode/agentRuns/edits';

const FILE = '/w/a.txt';

function edit(before: string | null, after: string | null, path = FILE): RunEditWire {
	return { toolCallId: 't1', path, before, after };
}

/** Ports over an in-memory disk that record what is done; `externalEdit` may be replaced to delay or fail. */
function fake(disk: Record<string, string | null>, externalEdit?: (path: string, change: () => Promise<void>, calls: string[]) => Promise<void>) {
	const calls: string[] = [];
	const files = new Map(Object.entries(disk));
	const ports: EditPorts = {
		read: path => Promise.resolve(files.get(path) ?? null),
		write: (path, text) => {
			calls.push(text === null ? `delete ${path}` : `write ${path} ${JSON.stringify(text)}`);
			if (text === null) {
				files.delete(path);
			} else {
				files.set(path, text);
			}
			return Promise.resolve();
		},
		externalEdit: async (path, change) => {
			calls.push(`externalEdit ${path}`);
			if (externalEdit) {
				await externalEdit(path, change, calls);
			} else {
				await change();
			}
			return undefined;
		},
	};
	return { calls, files, ports };
}

describe('EditApplier', () => {
	it('writes before, then after inside externalEdit', async () => {
		const { ports, calls, files } = fake({ [FILE]: 'after' });
		const applier = new EditApplier(ports, () => undefined);

		applier.apply(edit('b', 'after'));
		await applier.idle();

		expect(calls).toEqual([`write ${FILE} "b"`, `externalEdit ${FILE}`, `write ${FILE} "after"`]);
		expect(files.get(FILE)).toBe('after');
	});

	it('skips the before write when the disk already holds before', async () => {
		const { ports, calls } = fake({ [FILE]: 'b' });
		const applier = new EditApplier(ports, () => undefined);

		applier.apply(edit('b', 'after'));
		await applier.idle();

		expect(calls).toEqual([`externalEdit ${FILE}`, `write ${FILE} "after"`]);
	});

	it('a created file is deleted, then written inside the callback', async () => {
		const { ports, calls } = fake({ [FILE]: 'new' });
		const applier = new EditApplier(ports, () => undefined);

		applier.apply(edit(null, 'new'));
		await applier.idle();

		expect(calls).toEqual([`delete ${FILE}`, `externalEdit ${FILE}`, `write ${FILE} "new"`]);
	});

	it('a deleted file is put back, then deleted inside the callback', async () => {
		const { ports, calls } = fake({});
		const applier = new EditApplier(ports, () => undefined);

		applier.apply(edit('old', null));
		await applier.idle();

		expect(calls).toEqual([`write ${FILE} "old"`, `externalEdit ${FILE}`, `delete ${FILE}`]);
	});

	it('onApplied gets the id externalEdit resolved to, and is not called when it resolved to nothing', async () => {
		const applied: unknown[][] = [];
		const withId = fake({ [FILE]: 'after' });
		const idPorts: EditPorts = { ...withId.ports, externalEdit: async (_path, change) => { await change(); return 'edit-1'; } };

		const first = new EditApplier(idPorts, () => undefined, (...args) => { applied.push(args); });
		first.apply(edit('b', 'after'));
		await first.idle();
		const second = new EditApplier(withId.ports, () => undefined, (...args) => { applied.push(args); });
		second.apply(edit('b', 'after'));
		await second.idle();

		expect(applied).toEqual([['t1', FILE, 'edit-1']]);
	});

	it('edits run in arrival order', async () => {
		let release: () => void = () => undefined;
		const first = new Promise<void>(resolve => { release = resolve; });
		const { ports, calls } = fake({ '/w/a': 'A', '/w/b': 'B' }, async (path, change) => {
			if (path === '/w/a') {
				await first;
			}
			await change();
		});
		const applier = new EditApplier(ports, () => undefined);

		applier.apply(edit('a', 'A', '/w/a'));
		applier.apply(edit('b', 'B', '/w/b'));
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(calls).toEqual(['write /w/a "a"', 'externalEdit /w/a']);
		release();
		await applier.idle();

		expect(calls.filter(call => call.startsWith('externalEdit'))).toEqual(['externalEdit /w/a', 'externalEdit /w/b']);
		expect(calls.at(-1)).toBe('write /w/b "B"');
	});

	it('a failing externalEdit leaves the file at after', async () => {
		const logged: string[] = [];
		const { ports, calls, files } = fake({ [FILE]: 'after' }, () => Promise.reject(new Error('refused')));
		const applier = new EditApplier(ports, message => logged.push(message));

		applier.apply(edit('b', 'after'));
		await applier.idle();

		expect(calls.at(-1)).toBe(`write ${FILE} "after"`);
		expect(files.get(FILE)).toBe('after');
		expect(logged).toEqual([expect.stringContaining('refused')]);
	});

	it('idle waits for queued edits, and settles at once when there are none', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const { ports } = fake({ [FILE]: 'after' }, async (_path, change) => { await gate; await change(); });
		const applier = new EditApplier(ports, () => undefined);
		await applier.idle();

		applier.apply(edit('b', 'after'));
		let settled = false;
		const idle = applier.idle().then(() => { settled = true; });
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(settled).toBe(false);
		release();
		await idle;

		expect(settled).toBe(true);
	});
});
