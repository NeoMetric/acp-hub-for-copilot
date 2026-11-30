/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { StateStore } from '../ports/state';
import type { AnchorRecord } from './anchors';
import type { SavedSection } from './promptSections';
import { messageFingerprintOf, shortHash } from './sessionFingerprint';

export { messageFingerprintOf, shortHash };

const MAX_SAVED_SESSIONS = 40;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** The newest checkpoints of one session that are kept; a chat that long forks from its recent turns. */
const MAX_CHECKPOINTS_PER_SESSION = 50;
/** Across all sessions; the oldest sessions give up their oldest checkpoints first. */
const MAX_CHECKPOINTS = 400;
/**
 * The layout of {@link SavedSession} that is written now. Version 3 holds anchors; an entry
 * of version 2 holds `history` instead and is upgraded the first time a request matches it.
 */
export const SAVED_SESSION_VERSION = 3;

/**
 * The end of a finished turn: a point a chat can be forked from. The agent finds the
 * message by its id, or by what it said when the id is no use any more.
 */
export interface Checkpoint {
	/** How many client messages the session held there, counting the agent's reply that ended the turn; what a version 2 entry matches on. */
	readonly messages: number;
	/** How many anchors the session held there, the reply that ended the turn included. */
	readonly anchors?: number;
	/** The agent's id of the last message of the turn. */
	readonly messageId: string;
	/** `sha256:<hex>` of that message's text. */
	readonly fingerprint: string;
	/** Which of the agent's messages with that fingerprint this is, counting from 1. */
	readonly occurrence: number;
	/** Message occurrences through this point, including intermediate agent messages. */
	readonly messageCounts?: Readonly<Record<string, number>>;
}

/**
 * What is remembered of a chat's agent session so that a later request can pick
 * the conversation up again instead of pasting it into a new session: after the
 * window was reloaded, or in a chat forked from this one. The agent keeps the
 * transcript on disk; only the way back to it is stored here.
 */
export interface SavedSession {
	readonly version?: number;
	readonly key: string;
	/** The agent's id of the session, which names its transcript. */
	readonly sessionId: string;
	readonly cwd: string;
	/** The anchors of the session, in order (version 3). */
	readonly anchors?: readonly AnchorRecord[];
	/** What the session took after its last whole anchor (version 3). */
	readonly tail?: readonly string[];
	/** Version 2: hashes of every client message the session had been given, as the engine then fingerprinted them. */
	readonly history?: readonly string[];
	/** The tools, the guidance and the session prompt the session opened with; a cache hit needs all three unchanged. */
	readonly toolsHash: string;
	readonly toolPresentation?: 'catalog';
	/** The tool names behind `toolsHash`, so a later window can say which tools were added or removed. */
	readonly toolNames?: readonly string[];
	readonly guidanceHash: string;
	readonly promptHash: string;
	/** The sections of the prompt as hashes of their lines, so a later window can tell what changed when the guidance hash differs. */
	readonly promptSections?: readonly SavedSection[];
	/** Entries saved before sections existed hold the lines of one section of guidance; they are still read. */
	readonly guidanceLines?: readonly string[];
	/** The ends of the turns the session has finished, oldest first. */
	readonly checkpoints?: readonly Checkpoint[];
	/** Set when the extension made this session by forking, so it may remove it from the agent once the entry expires. */
	readonly forked?: boolean;
	readonly savedAt: number;
}

export function toolsHashOf(names: Iterable<string>): string {
	return shortHash([...names].sort().join('\n'));
}

export interface ReuseCheck {
	readonly cwd: string;
	readonly toolsHash: string;
	readonly toolPresentation?: 'catalog';
	readonly guidanceHash: string;
}

/**
 * Why a saved session cannot serve a request, or undefined when it can.
 * `ignoreGuidance` leaves the guidance out, for a chat resuming its own session:
 * the host renders its prompt differently from one window to the next, and the
 * conversation is worth more than the old wording of that prompt.
 * `ignoreTools` does the same for the tools: Copilot offers a different set from one
 * request to the next, and the resumed session opens with the set of the request.
 */
export function mismatchOf(saved: SavedSession, check: ReuseCheck, options?: { readonly ignoreGuidance?: boolean; readonly ignoreTools?: boolean }): string | undefined {
	if (saved.toolPresentation !== check.toolPresentation) {
		return 'the tool presentation changed';
	}
	if (saved.cwd !== check.cwd) {
		return `folder changed (${saved.cwd} -> ${check.cwd})`;
	}
	if (!options?.ignoreTools && saved.toolsHash !== check.toolsHash) {
		return 'the offered tools changed';
	}
	if (!options?.ignoreGuidance && saved.guidanceHash !== check.guidanceHash) {
		return 'the workspace guidance changed';
	}
	return undefined;
}

function isCheckpoint(value: unknown): value is Checkpoint {
	const checkpoint = value as Partial<Checkpoint> | undefined;
	return typeof checkpoint?.messages === 'number' && typeof checkpoint.messageId === 'string' && typeof checkpoint.fingerprint === 'string' && typeof checkpoint.occurrence === 'number';
}

/** The entry with only its valid checkpoints; one whose checkpoints are not a list has none. */
function validated(entry: SavedSession): SavedSession {
	return { ...entry, checkpoints: Array.isArray(entry.checkpoints) ? entry.checkpoints.filter(isCheckpoint) : [] };
}

/** Keeps the newest checkpoints of each session and `MAX_CHECKPOINTS` in all, taking from the oldest sessions first. */
function trimCheckpoints(entries: readonly SavedSession[]): SavedSession[] {
	const trimmed = entries.map(entry => (entry.checkpoints?.length ?? 0) > MAX_CHECKPOINTS_PER_SESSION ? { ...entry, checkpoints: entry.checkpoints?.slice(-MAX_CHECKPOINTS_PER_SESSION) } : entry);
	let excess = trimmed.reduce((total, entry) => total + (entry.checkpoints?.length ?? 0), 0) - MAX_CHECKPOINTS;
	if (excess <= 0) {
		return trimmed;
	}
	const byAge = trimmed.map((entry, index) => ({ entry, index })).sort((a, b) => a.entry.savedAt - b.entry.savedAt);
	const result = [...trimmed];
	for (const { entry, index } of byAge) {
		if (excess <= 0) {
			break;
		}
		const drop = Math.min(excess, entry.checkpoints?.length ?? 0);
		result[index] = { ...entry, checkpoints: entry.checkpoints?.slice(drop) };
		excess -= drop;
	}
	return result;
}

/** The saved sessions, kept in extension state so they outlive the window. */
export class SavedSessionStore {
	/** storeKey keeps the sessions of different agents apart in the shared extension state. */
	constructor(private readonly state: StateStore | undefined, private readonly storeKey: string) { }

	private get deletionKey(): string {
		return `${this.storeKey}.deletions`;
	}

	/** The entries that have not expired; the first read after some expired writes the rest back. */
	all(): SavedSession[] {
		const now = Date.now();
		const stored = this.state?.get<SavedSession[]>(this.storeKey) ?? [];
		const entries = stored.filter(entry => now - entry.savedAt < MAX_AGE_MS).map(validated);
		if (entries.length !== stored.length) {
			this.write(entries, stored);
		}
		return entries;
	}

	find(key: string): SavedSession | undefined {
		return this.all().find(entry => entry.key === key);
	}

	save(entry: SavedSession): void {
		const all = this.all();
		const others = all.filter(existing => existing.key !== entry.key);
		this.write(trimCheckpoints([...others, validated(entry)].slice(-MAX_SAVED_SESSIONS)), all);
	}

	/** Points the entries of session `from` at `to`, a copy the extension made of it. */
	moveSession(from: string, to: string): void {
		const all = this.all();
		if (all.some(entry => entry.sessionId === from)) {
			this.write(all.map(entry => entry.sessionId === from ? { ...entry, sessionId: to, forked: true } : entry), all);
		}
	}

	forget(key: string): void {
		const all = this.all();
		if (all.some(entry => entry.key === key)) {
			this.write(all.filter(entry => entry.key !== key), all);
		}
	}

	/** Ids of sessions the extension forked whose entry is gone, which the agent may still hold. */
	pendingDeletions(): string[] {
		return this.state?.get<string[]>(this.deletionKey) ?? [];
	}

	settleDeletions(ids: readonly string[]): void {
		const pending = this.pendingDeletions();
		if (pending.some(id => ids.includes(id))) {
			void this.state?.update(this.deletionKey, pending.filter(id => !ids.includes(id)));
		}
	}

	/** Writes the entries; a forked session that no entry names any more is queued for deletion from the agent. */
	private write(entries: readonly SavedSession[], previous: readonly SavedSession[]): void {
		const orphaned = previous.filter(old => old.forked && !entries.some(entry => entry.sessionId === old.sessionId)).map(old => old.sessionId);
		void this.state?.update(this.storeKey, entries);
		if (orphaned.length > 0) {
			void this.state?.update(this.deletionKey, [...new Set([...this.pendingDeletions(), ...orphaned])].slice(-MAX_SAVED_SESSIONS * 2));
		}
	}
}
