/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunLogStore } from '../../../src/engine/agentRuns/runLog';

let folder: string;

beforeEach(() => {
	folder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-runlog-'));
});

afterEach(() => {
	fs.rmSync(folder, { recursive: true, force: true });
});

describe('RunLogStore', () => {
	it('gives back the header and the entries in order, to a store that opens the same folder later', () => {
		const runId = crypto.randomUUID();
		const first = new RunLogStore(folder);
		first.start({ runId, agent: 'mock', model: 'mock/mock-1', preset: 'client-tools' });
		first.append(runId, { at: 1, turn: 1, type: 'prompt', prompt: [{ type: 'text', text: 'hi' }] });
		first.append(runId, { at: 2, turn: 1, type: 'update', update: { sessionUpdate: 'agent_message_chunk' } });
		first.append(runId, { at: 3, turn: 1, type: 'end', stopReason: 'end_turn' });

		const log = new RunLogStore(folder).read(runId);

		expect(log).toEqual({
			runId, agent: 'mock', model: 'mock/mock-1', preset: 'client-tools',
			entries: [
				{ at: 1, turn: 1, type: 'prompt', prompt: [{ type: 'text', text: 'hi' }] },
				{ at: 2, turn: 1, type: 'update', update: { sessionUpdate: 'agent_message_chunk' } },
				{ at: 3, turn: 1, type: 'end', stopReason: 'end_turn' },
			],
		});
	});

	it('reads nothing for a run it never stored', () => {
		expect(new RunLogStore(folder).read(crypto.randomUUID())).toBeUndefined();
	});

	it('never builds a path from an id that is not a UUID', () => {
		const store = new RunLogStore(folder);
		fs.writeFileSync(path.join(folder, '..', 'x.jsonl'), '{"runId":"x"}\n');
		try {
			expect(store.read('../x')).toBeUndefined();
			expect(() => store.start({ runId: '../x', agent: 'a', model: 'm', preset: 'p' })).toThrow();
			expect(() => store.append('../x', { at: 1, turn: 1, type: 'end', stopReason: 'end_turn' })).toThrow();
		} finally {
			fs.rmSync(path.join(folder, '..', 'x.jsonl'), { force: true });
		}
	});

	it('skips a last line that was cut off', () => {
		const runId = crypto.randomUUID();
		const store = new RunLogStore(folder);
		store.start({ runId, agent: 'mock', model: 'mock/mock-1', preset: 'client-tools' });
		store.append(runId, { at: 1, turn: 1, type: 'end', stopReason: 'end_turn' });
		fs.appendFileSync(path.join(folder, `${runId}.jsonl`), '{"at":1');

		expect(store.read(runId)?.entries).toEqual([{ at: 1, turn: 1, type: 'end', stopReason: 'end_turn' }]);
	});
});
