/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import type { Migration } from '../../src/core/migrations';
import { mergeFolder, moveFolder } from '../shared/moveFolder';
import type { ServerMigrationContext } from './context';

// Frozen as of 2026-11-29: every fact below is copied from the source of that day.

/** The entries of an agent's folder that belong to an account, not to the install. */
const ACCOUNT_ENTRIES = ['workspace', 'logs', 'agents', 'requests', 'prompts', 'codex-home', 'claude-config'];
/** The entries holding a sign-in; where both sides have one, the old side wins. */
const SIGN_IN_ENTRIES = new Set(['codex-home', 'claude-config']);
const CLAUDE_TYPE = 'claude';
/** Claude adds a hash to a longer project folder name, which cannot be reproduced here. */
const MAX_PROJECT_NAME = 200;
const SIGN_IN_NOTICE = 'ACP Hub now keeps its own sign-in for each account, apart from your other apps. Sign in once; your chats are kept.';

interface AccountRecord {
	readonly id: string;
}

export const accountFolders: Migration<ServerMigrationContext> = {
	id: '2026-11-29-account-folders',
	description: 'Moves every account into its own folder under accounts/, and keeps the saved Claude chats resumable.',
	up: async context => {
		const failed: string[] = [];
		const run = async (key: string, unit: () => Promise<void> | void): Promise<void> => {
			if (context.state.get<boolean>(markerKey(key)) === true) {
				return;
			}
			try {
				await unit();
				await context.state.update(markerKey(key), true);
			} catch (error) {
				failed.push(key);
				context.log(`Moving account ${key} failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
			}
		};
		for (const type of context.agentTypes) {
			const extras = (context.config.get<readonly AccountRecord[]>(`agentAccounts.${type}`) ?? []).filter(record => record.id !== type);
			await run(type, async () => {
				moveDefault(context, type);
				if (type === CLAUDE_TYPE) {
					copyDefaultTranscripts(context);
					await signOutDefault(context);
				}
			});
			for (const { id } of extras) {
				await run(id, () => {
					moveExtra(context, id);
					if (type === CLAUDE_TYPE) {
						renameExtraProject(context, id);
					}
				});
			}
		}
		if (failed.length > 0) {
			throw new Error(`Accounts not moved: ${failed.join(', ')}`);
		}
	},
};

/** Progress marker of this migration only: an account that has it is never touched again. */
function markerKey(key: string): string {
	return `accounts.folderMoved.${key}`;
}

function oldFolder(context: ServerMigrationContext, key: string): string {
	return path.join(context.root, 'agents', key);
}

function newFolder(context: ServerMigrationContext, key: string): string {
	return path.join(context.root, 'accounts', key);
}

function moveDefault(context: ServerMigrationContext, key: string): void {
	const from = oldFolder(context, key);
	const to = newFolder(context, key);
	stop(context, from);
	for (const name of ACCOUNT_ENTRIES) {
		if (exists(path.join(from, name))) {
			moveEntry(path.join(from, name), path.join(to, name), SIGN_IN_ENTRIES.has(name));
		}
	}
}

function moveExtra(context: ServerMigrationContext, key: string): void {
	const from = oldFolder(context, key);
	const to = newFolder(context, key);
	if (!exists(from)) {
		return;
	}
	stop(context, from);
	if (!exists(to)) {
		moveFolder(from, to);
		return;
	}
	for (const name of fs.readdirSync(from)) {
		moveEntry(path.join(from, name), path.join(to, name), SIGN_IN_ENTRIES.has(name));
	}
	try {
		fs.rmSync(from, { recursive: true, force: true });
	} catch {
		// What cannot be removed is harmless: nothing runs from there any more.
	}
}

function stop(context: ServerMigrationContext, accountFolder: string): void {
	const registry = path.join(accountFolder, 'agents');
	if (exists(registry)) {
		context.stopLeftovers(registry);
	}
}

/** Moves one entry; `to` may already exist, and `moveFolder` must never be pointed at an existing target. */
function moveEntry(from: string, to: string, signIn: boolean): void {
	if (!exists(to)) {
		moveFolder(from, to);
	} else if (signIn) {
		fs.rmSync(to, { recursive: true, force: true });
		moveFolder(from, to);
	} else if (isDirectory(from) && isDirectory(to)) {
		mergeFolder(from, to);
	} else {
		moveFolder(from, freeName(to));
	}
}

function copyDefaultTranscripts(context: ServerMigrationContext): void {
	const sessions = context.state.get<readonly { sessionId?: unknown }[]>(`acpHub.savedSessions.${CLAUDE_TYPE}`) ?? [];
	const ids = sessions.map(entry => entry.sessionId).filter((id): id is string => typeof id === 'string' && id !== '' && path.basename(id) === id);
	if (ids.length === 0) {
		return;
	}
	const oldName = projectName(path.join(oldFolder(context, CLAUDE_TYPE), 'workspace'));
	const newName = projectName(path.join(newFolder(context, CLAUDE_TYPE), 'workspace'));
	if (oldName.length > MAX_PROJECT_NAME || newName.length > MAX_PROJECT_NAME) {
		context.log('Saved Claude chats were not carried over: the working folder name is too long to find them.', 'warn');
		return;
	}
	const previousConfig = context.env.CLAUDE_CONFIG_DIR || path.join(context.homedir, '.claude');
	const source = findChild(path.join(previousConfig, 'projects'), oldName, context.platform === 'win32');
	const target = path.join(newFolder(context, CLAUDE_TYPE), 'claude-config', 'projects', newName);
	for (const id of ids) {
		const transcript = source && path.join(source, `${id}.jsonl`);
		if (!source || !transcript || !exists(transcript)) {
			context.log(`Saved Claude chat ${id} has no transcript to carry over.`, 'warn');
			continue;
		}
		fs.mkdirSync(target, { recursive: true });
		copyMissing(transcript, path.join(target, `${id}.jsonl`));
		copyMissing(path.join(source, id), path.join(target, id));
	}
}

function renameExtraProject(context: ServerMigrationContext, key: string): void {
	const oldName = projectName(path.join(oldFolder(context, key), 'workspace'));
	const newName = projectName(path.join(newFolder(context, key), 'workspace'));
	if (oldName.length > MAX_PROJECT_NAME || newName.length > MAX_PROJECT_NAME) {
		context.log(`Claude chats of ${key} were not renamed: the working folder name is too long to find them.`, 'warn');
		return;
	}
	const projects = path.join(newFolder(context, key), 'claude-config', 'projects');
	const found = findChild(projects, oldName, context.platform === 'win32');
	if (!found || path.basename(found) === newName) {
		return;
	}
	moveEntry(found, path.join(projects, newName), false);
}

async function signOutDefault(context: ServerMigrationContext): Promise<void> {
	if (context.state.get<boolean>(`signedIn.${CLAUDE_TYPE}`) === true) {
		await context.state.update(`signedIn.${CLAUDE_TYPE}`, false);
		await context.state.update(`accounts.signInNotice.${CLAUDE_TYPE}`, SIGN_IN_NOTICE);
	}
}

/** The folder name Claude gives a working folder, which the hub runs as `normalize(<account folder>/workspace)`. */
function projectName(folder: string): string {
	return normalize(folder).replace(/[^a-zA-Z0-9]/g, '-');
}

function normalize(folder: string): string {
	const trimmed = folder.trim();
	const stripped = trimmed.replace(/[\\/]+$/, '');
	const root = stripped === '' || /^[A-Za-z]:$/.test(stripped) ? trimmed : stripped;
	return root.replace(/^[A-Z]:/, drive => drive.toLowerCase());
}

function findChild(parent: string, name: string, ignoreCase: boolean): string | undefined {
	if (exists(path.join(parent, name))) {
		return path.join(parent, name);
	}
	if (!ignoreCase || !isDirectory(parent)) {
		return undefined;
	}
	const wanted = name.toLowerCase();
	const match = fs.readdirSync(parent).find(child => child.toLowerCase() === wanted);
	return match === undefined ? undefined : path.join(parent, match);
}

/** Copies a file or folder unless the target is there; it lands under its name only once complete. */
function copyMissing(from: string, to: string): void {
	if (!exists(from) || exists(to)) {
		return;
	}
	const partial = `${to}.partial`;
	fs.rmSync(partial, { recursive: true, force: true });
	try {
		fs.cpSync(from, partial, { recursive: true });
		fs.renameSync(partial, to);
	} catch (error) {
		fs.rmSync(partial, { recursive: true, force: true });
		throw error;
	}
}

function freeName(target: string): string {
	let candidate = `${target}.old`;
	for (let n = 2; exists(candidate); n++) {
		candidate = `${target}.old${n}`;
	}
	return candidate;
}

function exists(target: string): boolean {
	try {
		fs.lstatSync(target);
		return true;
	} catch {
		return false;
	}
}

function isDirectory(target: string): boolean {
	try {
		return fs.statSync(target).isDirectory();
	} catch {
		return false;
	}
}
