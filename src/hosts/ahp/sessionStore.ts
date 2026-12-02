/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PickerNames } from '../../core/clientFolders';
import type { ChatState, SessionState, TerminalState } from './protocol';

/** The run a chat uses, and the agent's own session id once it has one. */
export interface StoredRun {
	runId: string;
	agentSessionId?: string;
	/** The key of the agent the run is on; a run stored without it matches any agent. */
	agent?: string;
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
	/** Texts of edits kept inline by older records, by the URI they are served under; they move to files when loaded. */
	contents: Record<string, string>;
	/** The hash of each edit text, by the URI it is served under; the text lives in a file beside the record. */
	blobs?: Record<string, string>;
	/** The names of the approval and mode pickers the session was created under; absent means the neutral names. */
	pickers?: PickerNames;
}

/** One JSON file per session under `<dir>/sessions`, written whole and swapped in by a rename. */
export class AhpSessionStore {
	private readonly folder: string;
	private readonly blobFolder: string;

	constructor(dir: string, private readonly log: (message: string) => void = () => undefined) {
		this.folder = path.join(dir, 'sessions');
		this.blobFolder = path.join(dir, 'contents');
	}

	/** Writes a text under its hash in the session's folder, once, and returns the hash. */
	writeContent(resource: string, text: string): string {
		const hash = createHash('sha256').update(text).digest('hex');
		const folder = this.blobsOf(resource);
		const file = path.join(folder, hash);
		if (!fs.existsSync(file)) {
			fs.mkdirSync(folder, { recursive: true });
			const temp = `${file}.${process.pid}.tmp`;
			fs.writeFileSync(temp, text);
			fs.renameSync(temp, file);
		}
		return hash;
	}

	readContent(resource: string, hash: string): string | undefined {
		if (!/^[0-9a-f]{64}$/.test(hash)) {
			return undefined;
		}
		try {
			return fs.readFileSync(path.join(this.blobsOf(resource), hash), 'utf8');
		} catch {
			return undefined;
		}
	}

	private blobsOf(resource: string): string {
		return path.join(this.blobFolder, createHash('sha1').update(resource).digest('hex'));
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
				records.push({ terminals: {}, runs: {}, contents: {}, blobs: {}, ...record } as StoredSession);
			} catch (error) {
				this.log(`Skipped the stored session ${name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	remove(resource: string): void {
		fs.rmSync(this.blobsOf(resource), { recursive: true, force: true });
		fs.rmSync(this.fileOf(resource), { force: true });
	}

	private fileOf(resource: string): string {
		return path.join(this.folder, `${createHash('sha1').update(resource).digest('hex')}.json`);
	}
}
