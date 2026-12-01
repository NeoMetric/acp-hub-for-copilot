import { beforeAll, describe, expect, it } from 'vitest';
import { ChannelStore } from '../../../src/hosts/ahp/channels';
import { loadReducers, negotiateVersion, ROOT, type ChatState, type Reducers } from '../../../src/hosts/ahp/protocol';

const CHAT = 'chat://c1';
const OTHER = 'chat://c2';
const turnStarted = (turnId: string) => ({
	type: 'chat/turnStarted',
	turnId,
	userMessage: { text: 'hi' }
}) as never;

let reducers: Reducers;
beforeAll(async () => {
	reducers = await loadReducers();
});

function chatState(): ChatState {
	return { turns: [], status: 1 } as unknown as ChatState;
}

describe('ChannelStore', () => {
	it('applies a chat action through the official reducer', () => {
		const store = new ChannelStore(reducers);
		store.create(CHAT, 'chat', chatState());
		const envelope = store.apply(CHAT, turnStarted('t1'));
		expect(store.state<ChatState>(CHAT)?.activeTurn?.id).toBe('t1');
		expect(store.serverSeq).toBe(1);
		expect(envelope.serverSeq).toBe(1);
		expect(envelope.channel).toBe(CHAT);
		expect(store.kindOf(CHAT)).toBe('chat');
	});

	it('records rejections without changing state', () => {
		const store = new ChannelStore(reducers);
		store.create(CHAT, 'chat', chatState());
		const before = structuredClone(store.state(CHAT));
		const envelope = store.reject(CHAT, turnStarted('t1'), { clientId: 'a', clientSeq: 1 }, 'busy');
		expect(store.state(CHAT)).toEqual(before);
		expect(envelope.rejectionReason).toBe('busy');
		expect(envelope.origin).toEqual({ clientId: 'a', clientSeq: 1 });
	});

	it('replays actions after a sequence for subscribed channels only', () => {
		const store = new ChannelStore(reducers);
		store.create(CHAT, 'chat', chatState());
		store.create(OTHER, 'chat', chatState());
		store.apply(CHAT, turnStarted('t1'));
		store.apply(OTHER, turnStarted('t2'));
		const replay = store.actionsAfter(1, new Set([CHAT, OTHER]));
		expect(replay?.map(e => e.serverSeq)).toEqual([2]);
		expect(store.actionsAfter(0, new Set([CHAT]))?.map(e => e.channel)).toEqual([CHAT]);
	});

	it('answers undefined when the gap predates the buffer', () => {
		const store = new ChannelStore(reducers, 2);
		store.create(CHAT, 'chat', chatState());
		store.apply(CHAT, turnStarted('t1'));
		store.reject(CHAT, turnStarted('t2'), undefined, 'x');
		store.reject(CHAT, turnStarted('t3'), undefined, 'x');
		expect(store.actionsAfter(0, new Set([CHAT]))).toBeUndefined();
		expect(store.actionsAfter(1, new Set([CHAT]))).toHaveLength(2);
	});

	it('snapshots with the current sequence and notifies listeners', () => {
		const store = new ChannelStore(reducers);
		store.create(ROOT, 'root', { agents: [], activeSessions: 0 } as never);
		const seen: number[] = [];
		const off = store.onEnvelope(e => seen.push(e.serverSeq));
		store.create(CHAT, 'chat', chatState());
		store.apply(CHAT, turnStarted('t1'));
		off();
		store.apply(CHAT, turnStarted('t2'));
		expect(seen).toEqual([1]);
		expect(store.snapshot(CHAT)).toMatchObject({ resource: CHAT, fromSeq: 2 });
	});
});

describe('negotiateVersion', () => {
	it('negotiates the highest 1.x version', () => {
		expect(negotiateVersion(['0.10.0', '1.1.0', '1.0.0'])).toBe('1.1.0');
		expect(negotiateVersion(['2.0.0'])).toBeUndefined();
	});
});
