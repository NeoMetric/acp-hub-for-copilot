/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChatState, SessionState, TerminalState } from './protocol';

/** The run a chat uses, and the agent's own session id once it has one. */
export interface StoredRun {
	runId: string;
	agentSessionId?: string;
}

/** Everything the host keeps of a session so it can be read, and continued, after a restart. */
export interface StoredSession {
	resource: string;
	createdAt: string;
	session: SessionState;
	chats: ChatState[];
	terminals: Record<string, TerminalState>;
	/** The run of each chat, by chat URI. */
	runs: Record<string, StoredRun>;
	/** The texts of edits, by the URI they are served under. */
	contents: Record<string, string>;
}

/** One JSON file per session under `<dir>/sessions`, written whole and swapped in by a rename. */
export class AhpSessionStore {
	private readonly folder: string;

	constructor(dir: string, private readonly log: (message: string) => void = () => undefined) {
		this.folder = path.join(dir, 'sessions');
	}

	save(record: StoredSession): void {
		fs.mkdirSync(this.folder, { recursive: true });
		const file = this.fileOf(record.resource);
		const temp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(temp, JSON.stringify(record));
		fs.renameSync(temp, file);
	}

	/** Every readable stored session, oldest first; a file that cannot be read is skipped. */
	all(): StoredSession[] {
		let names: string[];
		try {
			names = fs.readdirSync(this.folder).filter(name => name.endsWith('.json'));
		} catch {
			return [];
		}
		const records: StoredSession[] = [];
		for (const name of names) {
			try {
				const record = JSON.parse(fs.readFileSync(path.join(this.folder, name), 'utf8')) as Partial<StoredSession>;
				if (typeof record.resource !== 'string' || typeof record.createdAt !== 'string' || !record.session || !Array.isArray(record.chats)) {
					throw new Error('The file is not a stored session.');
				}
				records.push({ terminals: {}, runs: {}, contents: {}, ...record } as StoredSession);
			} catch (error) {
				this.log(`Skipped the stored session ${name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	remove(resource: string): void {
		fs.rmSync(this.fileOf(resource), { force: true });
	}

	private fileOf(resource: string): string {
		return path.join(this.folder, `${createHash('sha1').update(resource).digest('hex')}.json`);
	}
}
