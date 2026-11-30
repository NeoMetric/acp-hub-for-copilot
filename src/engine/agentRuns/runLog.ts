/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunLogEntryWire, RunLogWire } from '../../hosts/http/wire';

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RunHeader {
	readonly runId: string;
	readonly agent: string;
	readonly model: string;
	readonly preset: string;
}

/**
 * Stores what happened in each run, one file per run: the first line is the header and every later
 * line is one entry. A client reads it back to show a run again after it was closed.
 */
export class RunLogStore {

	constructor(private readonly folder: string) { }

	start(header: RunHeader): void {
		const file = this.fileOf(header.runId);
		fs.mkdirSync(this.folder, { recursive: true });
		fs.writeFileSync(file, `${JSON.stringify(header)}\n`, 'utf8');
	}

	append(runId: string, entry: RunLogEntryWire): void {
		fs.appendFileSync(this.fileOf(runId), `${JSON.stringify(entry)}\n`, 'utf8');
	}

	/** The run as stored, or `undefined` when there is none; a last line cut off by a crash is left out. */
	read(runId: string): RunLogWire | undefined {
		if (!RUN_ID.test(runId)) {
			return undefined;
		}
		let text: string;
		try {
			text = fs.readFileSync(this.fileOf(runId), 'utf8');
		} catch {
			return undefined;
		}
		const lines = text.split('\n').filter(line => line.length > 0);
		const header = parse(lines.shift()) as RunHeader | undefined;
		if (!header) {
			return undefined;
		}
		const entries: RunLogEntryWire[] = [];
		for (const line of lines) {
			const entry = parse(line) as RunLogEntryWire | undefined;
			if (entry) {
				entries.push(entry);
			}
		}
		return { runId: header.runId, agent: header.agent, model: header.model, preset: header.preset, entries };
	}

	/** Refuses an id that is not a UUID, so no path is ever built from client text. */
	private fileOf(runId: string): string {
		if (!RUN_ID.test(runId)) {
			throw new Error('A run id is a UUID.');
		}
		return path.join(this.folder, `${runId}.jsonl`);
	}
}

function parse(line: string | undefined): unknown {
	if (!line) {
		return undefined;
	}
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}