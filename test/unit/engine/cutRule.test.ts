/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../../src/adapters/claude';
import { anchorKeyOfResponse, cutOf, rawFingerprintOf, takeContinuation, type AnchorRecord } from '../../../src/engine/chat/anchors';
import { shortHash } from '../../../src/engine/chat/sessionStore';
import type { ChatMessage } from '../../../src/engine/model/chat';
import { Client, World } from './equivalence/client';

const user = (text: string): ChatMessage => ({ role: 'user', parts: [{ type: 'text', text }] });
const reply = (text: string): ChatMessage => ({ role: 'assistant', parts: [{ type: 'text', text }] });
const anchor = (text: string): AnchorRecord => ({ key: shortHash(anchorKeyOfResponse(text, []) ?? '') });

describe('the cut rule', () => {
	it('starts a session that holds nothing afresh', () => {
		expect(cutOf({ anchors: [], tail: [] }, [user('q1')], 0)).toEqual({ kind: 'fresh' });
	});

	it('continues a chat whose anchors and tail are all present', () => {
		const state = { anchors: [anchor('a1')], tail: [rawFingerprintOf(user('q2'))] };
		expect(cutOf(state, [user('q1'), reply('a1'), user('q2'), user('q3')], 0)).toEqual({ kind: 'continue', start: 3 });
	});

	it('rewrites at the last held anchor when a reply is gone', () => {
		const state = { anchors: [anchor('a1'), anchor('a2')], tail: [] };
		expect(cutOf(state, [user('q1'), reply('a1'), user('q2, edited')], 0)).toMatchObject({ kind: 'rewrite' });
	});

	it('rewrites at the last anchor when the tail differs', () => {
		const state = { anchors: [anchor('a1')], tail: [rawFingerprintOf(user('q2'))] };
		expect(cutOf(state, [user('q1'), reply('a1'), user('q2, regenerated'), user('q3')], 0)).toMatchObject({ kind: 'rewrite' });
	});

	it('reads a request that adds nothing to what the session holds as a rewrite', () => {
		const state = { anchors: [anchor('a1')], tail: [rawFingerprintOf(user('q2'))] };
		expect(cutOf(state, [user('q1'), reply('a1'), user('q2'), user('reminder')], 1)).toMatchObject({ kind: 'rewrite' });
	});

	it('makes a response with calls whole once the request answers its calls', () => {
		const call: ChatMessage = { role: 'assistant', parts: [{ type: 'tool-call', callId: 'acp-hub-1', name: 'read', input: {} }] };
		const key = shortHash(anchorKeyOfResponse('', ['acp-hub-1']) ?? '');
		const state = { anchors: [anchor('a1'), { key, partial: true as const }], tail: [`~${key}`] };
		takeContinuation(state, [user('q1'), reply('a1'), user('q2'), call, user('result')], 5);
		expect(state.anchors).toEqual([anchor('a1'), { key }]);
		expect(state.tail).toEqual([rawFingerprintOf(user('result'))]);
	});

	it('goes on after a response whose calls the client cancelled and dropped', () => {
		const key = shortHash(anchorKeyOfResponse('', ['acp-hub-2']) ?? '');
		const state = { anchors: [anchor('a1'), { key, partial: true as const }], tail: [rawFingerprintOf(user('result 1')), `~${key}`] };
		expect(cutOf(state, [user('q1'), reply('a1'), user('result 1'), user('q2')], 0)).toEqual({ kind: 'continue', start: 3 });
	});

	it('takes what follows the last anchor as the tail of a continued turn', () => {
		const state = { anchors: [anchor('a1')], tail: ['stale'] };
		takeContinuation(state, [user('q1'), reply('a1'), user('result'), user('reminder')], 3);
		expect(state.tail).toEqual([rawFingerprintOf(user('result'))]);
	});
});

describe('a reply the client changed on the way back', () => {
	const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-cut-'));
	afterAll(() => fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

	it('forks at the previous checkpoint instead of starting over', async () => {
		const world = new World(claudeAdapter, storageDir);
		const chat = new Client(world, 'vscode');
		world.agent.script({ say: 'first answer' });
		await chat.send('question 1');
		world.agent.script({ say: 'Your <environment_info>settings</environment_info> are fine.' });
		await chat.send('question 2');
		// The client stripped a section it knows out of the reply before sending it back.
		const index = chat.history.map(entry => entry.kind === 'raw' && entry.message.role === 'assistant').lastIndexOf(true);
		chat.history[index] = { kind: 'raw', message: reply('Your  are fine.') };
		await chat.send('question 3');
		await world.close();

		expect(world.log.at(-1)?.op).toBe('fork:s1@s1-m1#1 prompt');
	});
});
