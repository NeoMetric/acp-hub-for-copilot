/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { StateStore } from '../../src/engine/ports/state';
import { guidanceChangeBlock } from '../../src/engine/chat/assemble';
import { findReusable } from '../../src/engine/chat/reuse';
import { savedSectionsOf, sectionsHashOf } from '../../src/engine/chat/promptSections';
import { describeToolChange, toolChangeOf } from '../../src/engine/chat/keys';
import { messageFingerprintOf, mismatchOf, SavedSessionStore, shortHash, toolsHashOf, type ReuseCheck, type SavedSession } from '../../src/engine/chat/sessionStore';
import { recordTaken, type AnchorRecord } from '../../src/engine/chat/anchors';
import { lastUserMessageIndex } from '../../src/engine/chat/messages';
import type { ChatMessage } from '../../src/engine/model/chat';

const check: ReuseCheck = { cwd: '/work', toolsHash: toolsHashOf(['a', 'b']), guidanceHash: 'g1' };

function saved(key: string, history: string[], overrides: Partial<SavedSession> = {}): SavedSession {
	return { key, sessionId: `s-${key}`, cwd: '/work', history: history.map(shortHash), toolsHash: check.toolsHash, guidanceHash: check.guidanceHash, promptHash: 'p', savedAt: 1, ...overrides };
}

describe('toolsHashOf', () => {
	it('ignores the order of the tools', () => {
		expect(toolsHashOf(['b', 'a'])).toBe(toolsHashOf(['a', 'b']));
		expect(toolsHashOf(['a'])).not.toBe(toolsHashOf(['a', 'b']));
	});
});

describe('mismatchOf', () => {
	it('names what changed', () => {
		expect(mismatchOf(saved('k', ['u1']), check)).toBeUndefined();
		expect(mismatchOf(saved('k', ['u1'], { cwd: '/other' }), check)).toContain('folder');
		expect(mismatchOf(saved('k', ['u1'], { toolsHash: 'x' }), check)).toContain('tools');
		expect(mismatchOf(saved('k', ['u1'], { guidanceHash: 'x' }), check)).toContain('guidance');
	});

	it('can leave the guidance out while still checking the rest', () => {
		expect(mismatchOf(saved('k', ['u1'], { guidanceHash: 'x' }), check, { ignoreGuidance: true })).toBeUndefined();
		expect(mismatchOf(saved('k', ['u1'], { guidanceHash: 'x', toolsHash: 'y' }), check, { ignoreGuidance: true })).toContain('tools');
	});

	it('can leave the tools out while still checking the rest', () => {
		const options = { ignoreGuidance: true, ignoreTools: true };
		expect(mismatchOf(saved('k', ['u1'], { guidanceHash: 'x', toolsHash: 'y' }), check, options)).toBeUndefined();
		expect(mismatchOf(saved('k', ['u1'], { toolsHash: 'y', cwd: '/other' }), check, options)).toContain('folder');
	});

	it('rejects an incompatible tool presentation even when tool changes are allowed', () => {
		const options = { ignoreGuidance: true, ignoreTools: true };
		expect(mismatchOf(saved('k', ['u1']), { ...check, toolPresentation: 'catalog' }, options)).toContain('presentation');
		expect(mismatchOf(saved('k', ['u1'], { toolPresentation: 'catalog' }), check, options)).toContain('presentation');
		expect(mismatchOf(saved('k', ['u1'], { toolPresentation: 'catalog' }), { ...check, toolPresentation: 'catalog' }, options)).toBeUndefined();
	});
});

describe('toolChangeOf', () => {
	it('lists the tools added and removed', () => {
		expect(toolChangeOf(['a', 'b'], ['b', 'c', 'd'])).toEqual({ added: ['c', 'd'], removed: ['a'] });
		expect(toolChangeOf(['a'], ['a'])).toEqual({ added: [], removed: [] });
		expect(describeToolChange({ added: ['c'], removed: [] })).toBe('1 tool(s) added (c), 0 removed');
	});
});

describe('guidanceChangeBlock', () => {
	it('retracts a section by its label and sends the instructions of the new one whole', () => {
		const long = 'x'.repeat(20_000);
		const block = guidanceChangeBlock({ added: ['You are currently running in "Review" mode.', long], removed: 5, retired: [{ id: 'mode:Plan', label: 'Plan mode' }], goneLines: [] });

		expect(block.text).toContain('The "Plan mode" instructions no longer apply.');
		expect(block.text).toContain(long);
		expect(block.text).not.toContain('line(s) of the earlier guidance');
	});

	it('shows a short preview of the other lines that are gone, and counts the rest', () => {
		const gone = Array.from({ length: 25 }, (_, index) => `rule ${index} ${'y'.repeat(100)}`);
		const text = guidanceChangeBlock({ added: [], removed: 25, goneLines: gone }).text;

		expect(text).toContain('These lines of the earlier guidance no longer apply:');
		expect(text).toContain(`- rule 0 ${'y'.repeat(73)}…`);
		expect(text).toContain('- … and 5 more');
		expect(text).not.toContain('<guidance_update>');
	});

	it('only counts the lines that are gone when the earlier guidance is unknown', () => {
		expect(guidanceChangeBlock({ added: ['a'], removed: 3 }).text).toContain('3 line(s) of the earlier guidance no longer apply.');
	});
});

const sys: ChatMessage = { role: 'system', parts: [{ type: 'text', text: 'rules' }] };
const u = (text: string): ChatMessage => ({ role: 'user', parts: [{ type: 'text', text }] });
const a = (text: string): ChatMessage => ({ role: 'assistant', parts: [{ type: 'text', text }] });
const offered = [{ name: 'a', description: '', inputSchema: {} }, { name: 'b', description: '', inputSchema: {} }];
const here = { folders: undefined, cwd: '/work', prompt: undefined };

/** A version 3 entry of a session that holds `messages`: their replies as anchors, the rest after the last as its tail. */
function heldBy(key: string, messages: readonly ChatMessage[], overrides: Partial<SavedSession> = {}): SavedSession {
	const state = { anchors: [] as AnchorRecord[], tail: [] as string[] };
	recordTaken(state, messages, 0, messages.length, { from: 0, to: messages.length });
	return { version: 3, key, sessionId: `s-${key}`, cwd: '/work', anchors: state.anchors, tail: state.tail, toolsHash: check.toolsHash, guidanceHash: sectionsHashOf(undefined), promptHash: 'p', savedAt: Date.now(), ...overrides };
}

/** How version 2 fingerprinted a message with no tags in it, frozen here. */
function v2Hash(message: ChatMessage): string {
	if (message.role === 'system') {
		return shortHash('3:system');
	}
	const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
	return shortHash(`${message.role === 'user' ? 1 : 2}:${text}::`);
}

/** A version 2 entry saved at the start of the turn that ends in its last message, with a checkpoint after each reply. */
function v2Of(key: string, messages: readonly ChatMessage[], overrides: Partial<SavedSession> = {}): SavedSession {
	const replies = messages.flatMap((message, index) => message.role === 'assistant' ? [index + 1] : []);
	return {
		version: 2, key, sessionId: `s-${key}`, cwd: '/work', history: messages.map(v2Hash), toolsHash: check.toolsHash, guidanceHash: sectionsHashOf(undefined), promptHash: 'p', savedAt: Date.now(),
		checkpoints: replies.map((messages, index) => ({ messages, messageId: `m${index + 1}`, fingerprint: messageFingerprintOf(`m${index + 1}`), occurrence: 1 })),
		...overrides,
	};
}

const checkpointAt = (anchors: number) => ({ messages: 0, anchors, messageId: `m${anchors}`, fingerprint: messageFingerprintOf(`m${anchors}`), occurrence: 1 });

function storeOf(...entries: SavedSession[]): SavedSessionStore {
	const values = new Map<string, unknown>([['test.saved', entries]]);
	return new SavedSessionStore({ keys: () => [...values.keys()], get: <T>(key: string) => values.get(key) as T, update: (key, value) => { values.set(key, value); return Promise.resolve(); } }, 'test.saved');
}

const find = (store: SavedSessionStore, key: string, messages: readonly ChatMessage[]) =>
	findReusable(store, key, messages, 0, lastUserMessageIndex(messages), offered, here, true, () => undefined);

describe('finding a saved session to continue', () => {
	const source = heldBy('src', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3'), a('a3')], { checkpoints: [checkpointAt(1), checkpointAt(2), checkpointAt(3)] });

	it('forks a copied chat at the deepest checkpoint it holds, leaving the newest message for the prompt', () => {
		expect(find(storeOf(source), 'copy', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3, edited')])?.checkpoint?.anchors).toBe(2);
		expect(find(storeOf(source), 'copy', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3'), a('a3'), u('u4')])?.checkpoint?.anchors).toBe(3);
	});

	it('holds another chat\'s checkpoint to its reply and to the messages before it, not to the newest message', () => {
		expect(find(storeOf(source), 'copy', [sys, u('u1'), a('a1, other'), u('u2')])).toBeUndefined();
		expect(find(storeOf(source), 'copy', [sys, u('u1'), a('a1'), u('u2, edited')])?.checkpoint?.anchors).toBe(1);
		// The same reply after other words is another conversation.
		expect(find(storeOf(source), 'copy', [sys, u('u1, reworded'), a('a1'), u('u2')])).toBeUndefined();
	});

	it('ignores other tools and guidance, which a fork opens with anew, but not another folder', () => {
		expect(find(storeOf({ ...source, toolsHash: 'other', guidanceHash: 'other' }), 'copy', [sys, u('u1'), a('a1'), u('u2')])?.checkpoint?.anchors).toBe(1);
		expect(find(storeOf({ ...source, cwd: '/other' }), 'copy', [sys, u('u1'), a('a1'), u('u2')])).toBeUndefined();
	});

	it('prefers the more recent session when two reach the same depth', () => {
		const older = { ...source, sessionId: 'older', savedAt: Date.now() - 1000 };
		const newer = { ...source, key: 'src2', sessionId: 'newer' };
		expect(find(storeOf(older, newer), 'copy', [sys, u('u1'), a('a1'), u('u2')])?.saved.sessionId).toBe('newer');
	});

	it('prefers the deeper checkpoint across two sessions whose replies say the same', () => {
		const deep = heldBy('deep', [sys, u('u1'), a('Done.'), u('u2'), a('Done.'), u('u3')], { checkpoints: [checkpointAt(1), checkpointAt(2)] });
		const shallow = heldBy('shallow', [sys, u('u1'), a('Done.'), u('u2')], { checkpoints: [checkpointAt(1)] });
		const reuse = find(storeOf(shallow, deep), 'copy', [sys, u('u1'), a('Done.'), u('u2'), a('Done.'), u('u3, edited')]);
		expect(reuse?.saved.sessionId).toBe('s-deep');
		expect(reuse?.checkpoint?.anchors).toBe(2);
	});

	it('forks a session saved without checkpoints only at its end, with its tools and folder', () => {
		const plain = heldBy('plain', [sys, u('u1'), a('a1'), u('u2')]);
		expect(find(storeOf(plain), 'copy', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3')])?.saved.sessionId).toBe('s-plain');
		expect(find(storeOf(heldBy('later', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3')])), 'copy', [sys, u('u1'), a('a1'), u('u2')])).toBeUndefined();
		expect(find(storeOf({ ...plain, toolsHash: 'other' }), 'copy', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3')])).toBeUndefined();
	});

	it('resumes the chat\'s own session when every reply and what followed are in place', () => {
		const own = heldBy('k', [sys, u('u1'), a('a1'), u('u2'), a('a2')]);
		expect(find(storeOf(own), 'k', [sys, u('u1, rewrapped'), a('a1'), u('u2'), a('a2'), u('u3')])?.kind).toBe('resume');
	});

	it('resumes a version 2 entry whose replies are all in place, read as version 3', () => {
		const own = v2Of('k', [sys, u('u1'), a('a1'), u('u2')]);
		const reuse = find(storeOf(own), 'k', [sys, u('u1, rewrapped'), a('a1'), u('u2'), a('a2'), u('u3')]);
		expect(reuse?.kind).toBe('resume');
		expect(reuse?.saved.version).toBe(3);
		expect(reuse?.anchors).toHaveLength(2);
	});

	it('forks a version 2 entry at the deepest checkpoint before the first changed reply', () => {
		const own = v2Of('k', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3')]);
		const reuse = find(storeOf(own), 'k', [sys, u('u1'), a('a1'), u('u2, edited')]);
		expect(reuse?.kind).toBe('fork');
		expect(reuse?.checkpoint).toMatchObject({ messages: 3, anchors: 1 });
	});

	it('finds a version 2 checkpoint for a copied chat', () => {
		const other = v2Of('src', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3')]);
		expect(find(storeOf(other), 'copy', [sys, u('u1'), a('a1'), u('u2'), a('a2'), u('u3, in the copy')])?.checkpoint).toMatchObject({ messages: 5, anchors: 2 });
	});

	it('does not fork another chat from a version 2 entry that holds no reply to check', () => {
		const oneTurn = v2Of('y', [sys, u('context'), u('Y1')], { checkpoints: [{ messages: 4, messageId: 'm1', fingerprint: messageFingerprintOf('m1'), occurrence: 1 }] });
		expect(find(storeOf(oneTurn), 'z', [sys, u('context'), u('Z1'), a('ZA1'), u('Z2')])).toBeUndefined();
	});

	it('does not fork a chat that only shares the text of one reply with another', () => {
		const other = heldBy('y', [sys, u('q'), a('Done.'), u('q2')], { checkpoints: [checkpointAt(1)] });
		expect(find(storeOf(other), 'z', [sys, u('rename foo'), a('Renamed foo.'), u('and bar'), a('Done.'), u('next')])).toBeUndefined();
	});

	it('starts fresh for a version 2 entry whose reply held a tag the old fingerprint cut out', () => {
		const tagged = [sys, u('u1'), a('see <instructions>x</instructions> here'), u('u2')];
		const own = v2Of('k', tagged, { history: tagged.map(message => message.role === 'assistant' ? shortHash('2:see  here::') : v2Hash(message)), checkpoints: [] });
		expect(find(storeOf(own), 'k', [...tagged, a('a2'), u('u3')])).toBeUndefined();
	});
});

describe('messageFingerprintOf', () => {
	it('is the lowercase hex sha256 of the UTF-8 text', () => {
		expect(messageFingerprintOf('abc')).toBe('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
		expect(messageFingerprintOf('é')).toBe(`sha256:${createHash('sha256').update(Buffer.from([0xc3, 0xa9])).digest('hex')}`);
	});
});

describe('SavedSessionStore', () => {
	function memento(): StateStore {
		const values = new Map<string, unknown>();
		return {
			keys: () => [...values.keys()],
			get: <T>(key: string, fallback?: T) => (values.has(key) ? values.get(key) as T : fallback),
			update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); },
		};
	}

	it('replaces the entry of a key and forgets it', () => {
		const store = new SavedSessionStore(memento(), 'test.savedSessions');
		store.save({ ...saved('k', ['u1']), savedAt: Date.now() });
		store.save({ ...saved('k', ['u1', 'u2']), sessionId: 'next', savedAt: Date.now() });
		expect(store.all()).toHaveLength(1);
		expect(store.find('k')?.sessionId).toBe('next');
		store.forget('k');
		expect(store.find('k')).toBeUndefined();
	});

	it('drops entries that are too old', () => {
		const store = new SavedSessionStore(memento(), 'test.savedSessions');
		store.save({ ...saved('old', ['u1']), savedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 });
		expect(store.all()).toHaveLength(0);
	});

	it('drops checkpoints that are malformed', () => {
		const state = memento();
		const good = { messages: 3, messageId: 'm', fingerprint: 'sha256:x', occurrence: 1 };
		void state.update('test.savedSessions', [{ ...saved('k', ['u1']), savedAt: Date.now(), checkpoints: [good, { messages: 'x' }, null] }]);

		expect(new SavedSessionStore(state, 'test.savedSessions').all()[0].checkpoints).toEqual([good]);
	});

	it('keeps the newest checkpoints of a session and a bounded number in all', () => {
		const state = memento();
		const store = new SavedSessionStore(state, 'test.savedSessions');
		const checkpoints = (count: number, start = 1) => Array.from({ length: count }, (_, index) => ({ messages: start + index, messageId: `m${start + index}`, fingerprint: 'sha256:x', occurrence: 1 }));

		store.save({ ...saved('long', ['u1']), savedAt: Date.now(), checkpoints: checkpoints(80) });
		expect(store.find('long')?.checkpoints).toHaveLength(50);
		expect(store.find('long')?.checkpoints?.[0].messages).toBe(31);

		for (let index = 0; index < 10; index++) {
			store.save({ ...saved(`chat-${index}`, ['u1']), savedAt: Date.now() + index, checkpoints: checkpoints(50) });
		}
		const total = store.all().reduce((sum, entry) => sum + (entry.checkpoints?.length ?? 0), 0);
		expect(total).toBeLessThanOrEqual(400);
		expect(store.find('chat-9')?.checkpoints).toHaveLength(50);
		expect(store.find('long')?.checkpoints?.length ?? 0).toBeLessThan(50);
	});

	it('queues a forked session for deletion once its entry expires or is replaced, and not before', () => {
		const state = memento();
		const store = new SavedSessionStore(state, 'test.savedSessions');
		store.save({ ...saved('k', ['u1']), sessionId: 'forked', forked: true, savedAt: Date.now() });
		store.save({ ...saved('k', ['u1']), sessionId: 'forked', forked: true, savedAt: Date.now() });
		expect(store.pendingDeletions()).toEqual([]);

		store.save({ ...saved('k', ['u1', 'u2']), sessionId: 'next', savedAt: Date.now() });
		expect(store.pendingDeletions()).toEqual(['forked']);
		store.settleDeletions(['forked']);
		expect(store.pendingDeletions()).toEqual([]);

		store.save({ ...saved('own', ['u1']), sessionId: 'plain', savedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 });
		store.all();
		expect(store.pendingDeletions()).toEqual([]);

		store.save({ ...saved('old', ['u1']), sessionId: 'old-fork', forked: true, savedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 });
		store.all();
		expect(store.pendingDeletions()).toEqual(['old-fork']);
	});

	it('does nothing without extension state', () => {
		const store = new SavedSessionStore(undefined, 'test.savedSessions');
		store.save(saved('k', ['u1']));
		expect(store.all()).toEqual([]);
	});
});

describe('resuming a session saved before prompt sections existed', () => {
	const memento = (): StateStore => {
		const values = new Map<string, unknown>();
		return {
			keys: () => [...values.keys()],
			get: <T>(key: string, fallback?: T) => (values.has(key) ? values.get(key) as T : fallback),
			update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); },
		};
	};
	const lineHashes = (text: string): string[] => savedSectionsOf([{ id: 'x', text }])[0].lines as string[];
	const tools = [{ name: 'view', description: '', inputSchema: {} }];

	it('resumes a session saved with guidanceLines only, sending the lines it never saw', () => {
		const state = memento();
		const old = heldBy('k', [u('u1'), a('a1')], { guidanceHash: 'before', guidanceLines: lineHashes('Rules\nUse tabs'), toolsHash: toolsHashOf(['view']) });
		void state.update('test.savedSessions', [old]);
		const store = new SavedSessionStore(state, 'test.savedSessions');
		const prompt = [{ id: 'guidance', text: 'Rules\nUse spaces' }];
		const context = { folders: undefined, cwd: '/work', prompt };

		const reuse = findReusable(store, 'k', [u('u1'), a('a1'), u('u2')], 0, 2, tools, context, false, () => undefined);

		expect(reuse?.kind).toBe('resume');
		expect(reuse?.guidanceChange?.added).toEqual(['Use spaces']);
		expect(reuse?.guidanceChange?.removed).toBe(1);
		expect(sectionsHashOf(prompt)).not.toBe('before');
	});

	it('rebuilds an old direct session and resumes a session with the current catalog presentation', () => {
		const state = memento();
		const old = heldBy('k', [u('u1'), a('a1')], { toolsHash: toolsHashOf(['view']), guidanceHash: sectionsHashOf(undefined) });
		void state.update('test.savedSessions', [old]);
		const store = new SavedSessionStore(state, 'test.savedSessions');
		const context = { folders: undefined, cwd: '/work', prompt: undefined };
		const findIt = () => findReusable(store, 'k', [u('u1'), a('a1'), u('u2')], 0, 2, tools, context, true, () => undefined, 'catalog');
		expect(findIt()).toBeUndefined();
		store.save({ ...old, toolPresentation: 'catalog' });
		expect(findIt()?.kind).toBe('resume');
	});
});
