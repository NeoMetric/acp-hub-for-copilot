/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Log } from '../ports/host';
import type { ChatMessage, PromptSection, ToolDef } from '../model/chat';
import { anchorKeyOfMessage, matchAnchors, matchLeading, tailEntryOf, takeTail, type AnchorRecord } from './anchors';
import { isVersion2, legacyAgreement, upgradeV2 } from './legacyMatch';
import { mismatchOf, SAVED_SESSION_VERSION, shortHash, toolsHashOf, type Checkpoint, type ReuseCheck, type SavedSession, type SavedSessionStore } from './sessionStore';
import { describeToolChange, toolChangeOf } from './keys';
import { promptChangeOf, savedSectionsOf, sectionsHashOf, type SavedSection } from './promptSections';
import type { ChatContext, ChatSession, Reuse } from './types';

/** How many messages of the request the client will send again: all but the transient ones at its end. */
function takenOf(messages: readonly ChatMessage[], transient: number): number {
	return Math.max(0, messages.length - Math.max(transient, 0));
}

/**
 * Looks for a stored conversation that the request continues: this chat's own
 * after a window reload, or (for agents that can fork) the one a forked chat
 * was copied from. A stored conversation is recognised by its anchors, the
 * replies the engine gave, which the request still holds in order. Every step
 * is logged under "[reuse]" so a reload or a fork can be checked in the output.
 */
export function findReusable(saved: SavedSessionStore, key: string, messages: readonly ChatMessage[], transient: number, lastUser: number, tools: readonly ToolDef[], context: ChatContext, canFork: boolean, log: Log, toolPresentation?: 'catalog'): Reuse | undefined {
	const check: ReuseCheck = { cwd: context.cwd, toolsHash: toolsHashOf(tools.map(tool => tool.name)), guidanceHash: sectionsHashOf(context.prompt), toolPresentation };
	const taken = takenOf(messages, transient);
	const all = saved.all();
	log(`[reuse] No live session for ${key}: ${messages.length} message(s), last user message at ${lastUser}, ${all.length} saved session(s), tools ${check.toolsHash}, guidance ${check.guidanceHash}.`, 'debug');

	const own = all.find(entry => entry.key === key);
	if (own) {
		const resumable = mismatchOf(own, check, { ignoreGuidance: true, ignoreTools: true }) ?? undefined;
		const found = resumable === undefined ? resumeOf(own, messages, transient, taken) : { reason: resumable };
		if ('view' in found) {
			const view = found.view;
			log(`[reuse] Saved session ${own.sessionId} matches this chat (${view.anchors?.length ?? 0} reply/replies already in it${isVersion2(own) ? ', read from a version 2 entry' : ''}); resuming it.`, 'debug');
			if (own.toolsHash !== check.toolsHash) {
				const change = own.toolNames ? ` ${describeToolChange(toolChangeOf(own.toolNames, tools.map(tool => tool.name)))}.` : '';
				log(`[reuse] The offered tools differ from the saved ones (${own.toolsHash} -> ${check.toolsHash}); the resumed session gets the current set.${change}`, 'warn');
			}
			const held = { anchors: view.anchors ?? [], tail: view.tail ?? [] };
			if (own.guidanceHash === check.guidanceHash) {
				return { kind: 'resume', saved: view, ...held };
			}
			const guidanceChange = promptChangeOf(savedOf(own), context.prompt);
			const preview = guidanceChange.added.join(' | ').slice(0, 600);
			log(`[reuse] The workspace guidance differs from the saved one (${own.guidanceHash} -> ${check.guidanceHash}): ${guidanceChange.added.length} line(s) new, ${guidanceChange.removed} gone. Resuming anyway and sending the change. New: ${preview}`, 'warn');
			return { kind: 'resume', saved: view, ...held, guidanceChange };
		}
		log(`[reuse] Saved session ${own.sessionId} found under this key but not usable: ${found.reason}.`, 'warn');
	} else {
		log(canFork ? '[reuse] Nothing saved under this key; looking for a session this chat was forked from.' : '[reuse] Nothing saved under this key.', 'debug');
		logGuidanceAgainstLatest(all, check.cwd, context.prompt, log);
	}

	if (!canFork) {
		log('[reuse] Nothing to continue; starting a new session and restoring the chat as a transcript.', 'debug');
		return undefined;
	}

	// A chat that has a session of its own can only have been edited; any other may be a copy of another chat.
	const others = all.filter(entry => entry.key !== key);
	const fork = forkReuse(own ? [own] : others, messages, taken, lastUser, check, context, log, !own);
	if (fork) {
		return fork;
	}
	// A session saved before checkpoints existed can only be forked at its end.
	const source = own ? undefined : forkSourceOf(others.filter(entry => (entry.checkpoints?.length ?? 0) === 0), messages, transient, taken, lastUser, check);
	if (source) {
		log(`[reuse] This chat continues saved session ${source.sessionId} (${source.anchors?.length ?? 0} reply/replies, no checkpoints); forking it at its end.`);
		return { kind: 'fork', saved: source, anchors: source.anchors ?? [], tail: source.tail ?? [] };
	}
	log(`[reuse] No saved session to continue (${own ? 'the chat\'s own session' : `${others.length} other candidate(s)`} checked); starting a new session and restoring the chat as a transcript.`, 'debug');
	return undefined;
}

/**
 * The chat's own saved session as the request continues it, or why it does not: every
 * reply of the session must still be in the request in order, and what the session took
 * after its last reply must follow it unchanged. A version 2 entry is read by its replies' places.
 */
function resumeOf(own: SavedSession, messages: readonly ChatMessage[], transient: number, taken: number): { readonly view: SavedSession } | { readonly reason: string } {
	if (isVersion2(own)) {
		const agreed = legacyAgreement(own, messages, taken);
		return agreed === own.history.length
			? { view: upgradeV2(own, messages, own.history.length + 1) }
			: { reason: `the chat no longer agrees with the ${own.history.length} saved message(s) from message #${agreed}` };
	}
	const anchors = own.anchors ?? [];
	const match = matchAnchors(anchors, messages);
	if (!match.complete) {
		return { reason: `the chat no longer holds reply ${match.held + 1} of the ${anchors.length} the session gave` };
	}
	return takeTail(own.tail ?? [], messages, match.position, transient) === undefined
		? { reason: 'the messages after the session\'s last reply changed' }
		: { view: own };
}

/**
 * For a chat whose live session no longer fits its messages (an earlier message was edited):
 * the checkpoint of the chat's own saved session to fork from, if any. Logged under "[reuse]".
 */
export function findEditFork(saved: SavedSessionStore, key: string, messages: readonly ChatMessage[], transient: number, lastUser: number, context: ChatContext, log: Log, toolPresentation?: 'catalog'): Reuse | undefined {
	const check: ReuseCheck = { cwd: context.cwd, toolsHash: '', guidanceHash: sectionsHashOf(context.prompt), toolPresentation };
	const own = saved.find(key);
	if (!own) {
		log(`[reuse] The messages of ${key} changed but no session is saved under it; nothing to fork.`, 'debug');
		return undefined;
	}
	return forkReuse([own], messages, takenOf(messages, transient), lastUser, check, context, log, false);
}

/**
 * Where in the request a checkpoint of a version 3 entry ends, when the request holds every anchor
 * through it. Another chat's anchors (copy) must open the request; the chat's own may have another
 * model's replies between them.
 */
function checkpointEnd(entry: SavedSession, checkpoint: Checkpoint, messages: readonly ChatMessage[], copy: boolean): number | undefined {
	const count = checkpoint.anchors ?? 0;
	if (count <= 0 || !entry.anchors || entry.anchors.length < count) {
		return undefined;
	}
	const match = (copy ? matchLeading : matchAnchors)(entry.anchors.slice(0, count), messages);
	return match.complete && match.held === count ? match.end : undefined;
}

/** A checkpoint a request can continue from, and where it ends in the request. */
interface CheckpointMatch {
	readonly saved: SavedSession;
	readonly checkpoint: Checkpoint;
	readonly end: number;
}

/**
 * The deepest checkpoint, across `candidates`, that the request still holds and that leaves the
 * newest user message for the prompt. A session counts only when it is in the same folder; the
 * tools and the guidance may differ, since a fork opens with the ones of the request. copy says the
 * candidates are other chats, which the request must open with, not merely contain.
 */
function findCheckpoint(candidates: readonly SavedSession[], messages: readonly ChatMessage[], taken: number, lastUser: number, check: ReuseCheck, copy: boolean): CheckpointMatch | undefined {
	let best: CheckpointMatch | undefined;
	const consider = (match: CheckpointMatch): void => {
		if (!best || match.end > best.end || (match.end === best.end && match.saved.savedAt > best.saved.savedAt)) {
			best = match;
		}
	};
	for (const saved of candidates) {
		if (mismatchOf(saved, check, { ignoreGuidance: true, ignoreTools: true })) {
			continue;
		}
		if (isVersion2(saved)) {
			// A checkpoint inside the history is held to its reply too, and the one at its end only to the messages before it.
			// Only its replies can be compared, so another chat's entry needs one before the checkpoint that agrees.
			const agreed = legacyAgreement(saved, messages, taken);
			for (const checkpoint of saved.checkpoints ?? []) {
				const reach = Math.min(checkpoint.messages, saved.history.length);
				const verified = !copy || messages.slice(0, reach).some(message => message.role === 'assistant');
				if (checkpoint.messages > 0 && checkpoint.messages <= lastUser && reach <= agreed && verified) {
					consider({ saved, checkpoint, end: checkpoint.messages });
				}
			}
			continue;
		}
		for (const checkpoint of saved.checkpoints ?? []) {
			const end = checkpointEnd(saved, checkpoint, messages, copy);
			if (end !== undefined && end <= lastUser) {
				consider({ saved, checkpoint, end });
			}
		}
	}
	return best;
}

/** The fork from the deepest checkpoint of `candidates` that the request holds, with every candidate logged. */
function forkReuse(candidates: readonly SavedSession[], messages: readonly ChatMessage[], taken: number, lastUser: number, check: ReuseCheck, context: ChatContext, log: Log, copy: boolean): Reuse | undefined {
	for (const entry of candidates) {
		const reason = mismatchOf(entry, check, { ignoreGuidance: true, ignoreTools: true }) ?? ((entry.checkpoints?.length ?? 0) === 0 ? 'it has no checkpoints' : undefined);
		log(`[reuse] Fork candidate ${entry.sessionId} (${entry.anchors?.length ?? `version 2, ${entry.history?.length ?? 0} message`} reply/replies, ${entry.checkpoints?.length ?? 0} checkpoint(s)): ${reason ?? 'in this folder'}.`, 'debug');
	}
	const match = findCheckpoint(candidates, messages, taken, lastUser, check, copy);
	if (!match) {
		log(`[reuse] No checkpoint is held by this request (${messages.length} message(s), the newest user message at ${lastUser}).`, 'debug');
		return undefined;
	}
	const source = isVersion2(match.saved) ? upgradeV2(match.saved, messages, match.checkpoint.messages) : match.saved;
	const checkpoint = (source.checkpoints ?? []).find(entry => entry.messageId === match.checkpoint.messageId && entry.occurrence === match.checkpoint.occurrence && entry.messages === match.checkpoint.messages) ?? match.checkpoint;
	log(`[reuse] Deepest checkpoint: after ${match.end} of the ${messages.length} message(s), agent message ${checkpoint.messageId} (occurrence ${checkpoint.occurrence}) of saved session ${source.sessionId}; forking there.`);
	const anchors = (source.anchors ?? []).slice(0, checkpoint.anchors ?? 0);
	const held = { anchors, tail: forkTailOf(anchors, messages) };
	if (source.guidanceHash === check.guidanceHash) {
		return { kind: 'fork', saved: source, checkpoint, ...held };
	}
	const guidanceChange = promptChangeOf(savedOf(source), context.prompt);
	log(`[reuse] The workspace guidance differs from the saved one (${source.guidanceHash} -> ${check.guidanceHash}): ${guidanceChange.added.length} line(s) new, ${guidanceChange.removed} gone. Forking anyway and sending the change.`, 'warn');
	return { kind: 'fork', saved: source, checkpoint, ...held, guidanceChange };
}

/**
 * The tail of a fork: nothing when its checkpoint is a whole reply, and otherwise what came
 * between the last whole reply and the partial one it ends on, which is marked in it.
 */
function forkTailOf(anchors: readonly AnchorRecord[], messages: readonly ChatMessage[]): string[] {
	const match = matchAnchors(anchors, messages);
	const partial = new Set(anchors.filter(anchor => anchor.partial).map(anchor => anchor.key));
	return messages.slice(match.position, match.end).map(message => {
		const key = anchorKeyOfMessage(message);
		const hash = key === undefined ? undefined : shortHash(key);
		return hash !== undefined && partial.has(hash) ? `~${hash}` : tailEntryOf(message);
	});
}

/**
 * The saved session a chat with an unknown key was forked from, among sessions saved before
 * checkpoints existed: the one the request continues whole, deepest first, with the tools and
 * guidance unchanged. A fork taken before the latest turn of its source matches nothing; such
 * a fork needs a fork point, which a session without checkpoints cannot give.
 */
function forkSourceOf(candidates: readonly SavedSession[], messages: readonly ChatMessage[], transient: number, taken: number, lastUser: number, check: ReuseCheck): SavedSession | undefined {
	let best: { saved: SavedSession; depth: number; savedAt: number } | undefined;
	for (const candidate of candidates) {
		if (mismatchOf(candidate, check)) {
			continue;
		}
		let depth: number | undefined;
		let view = candidate;
		if (isVersion2(candidate)) {
			const length = candidate.history.length;
			const verified = messages.slice(0, length).some(message => message.role === 'assistant');
			if (length > 0 && length <= lastUser && verified && legacyAgreement(candidate, messages, taken) === length) {
				depth = length;
				view = upgradeV2(candidate, messages, length);
			}
		} else {
			const match = matchLeading(candidate.anchors ?? [], messages);
			const start = match.complete ? takeTail(candidate.tail ?? [], messages, match.position, transient) : undefined;
			if (start !== undefined && start > 0 && start <= lastUser) {
				depth = start;
			}
		}
		if (depth !== undefined && (!best || depth > best.depth || (depth === best.depth && candidate.savedAt > best.savedAt))) {
			best = { saved: view, depth, savedAt: candidate.savedAt };
		}
	}
	return best?.saved;
}

/** Logs how this chat's guidance differs from the latest saved session in the same folder, to show what Copilot changed. */
function logGuidanceAgainstLatest(all: readonly SavedSession[], cwd: string, prompt: readonly PromptSection[] | undefined, log: Log): void {
	const latest = all.filter(entry => entry.cwd === cwd).sort((a, b) => b.savedAt - a.savedAt)[0];
	if (!latest) {
		return;
	}
	const change = promptChangeOf(savedOf(latest), prompt);
	log(`[reuse] Guidance against latest saved session ${latest.sessionId} (${latest.guidanceHash} -> ${sectionsHashOf(prompt)}): ${change.added.length} line(s) new, ${change.removed} gone.`, 'debug');
}

/** The sections a saved session was opened with; one saved before sections existed holds its lines as a single section. */
function savedOf(entry: SavedSession): readonly SavedSection[] | undefined {
	return entry.promptSections ?? (entry.guidanceLines ? [{ id: 'guidance', lines: entry.guidanceLines }] : undefined);
}

/** Remembers where the conversation of a chat is stored, so a later window or a fork can continue it. */
export function rememberSession(saved: SavedSessionStore, key: string, session: ChatSession, log: Log): void {
	if (!session.hasPrompt) {
		return;
	}
	saved.save({
		version: SAVED_SESSION_VERSION,
		key,
		sessionId: session.acp.sessionId,
		cwd: session.context.cwd,
		anchors: [...session.anchors],
		tail: [...session.tail],
		toolsHash: session.toolsHash,
		toolPresentation: session.toolPresentation,
		toolNames: [...session.openedTools].sort(),
		guidanceHash: session.guidanceHash,
		promptHash: session.promptHash,
		promptSections: savedSectionsOf(session.context.prompt),
		checkpoints: [...session.checkpoints],
		forked: session.forked,
		savedAt: Date.now(),
	});
	log(`[reuse] Saved session ${session.acp.sessionId} for ${key}: ${session.anchors.length} reply/replies, ${session.checkpoints.length} checkpoint(s).`, 'debug');
}

export function promptHashOf(systemPromptAppend: string | undefined): string {
	return shortHash(systemPromptAppend ?? '');
}