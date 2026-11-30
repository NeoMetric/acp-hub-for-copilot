/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../../../src/adapters/claude';
import { codexAdapter } from '../../../../src/adapters/codex';
import { googleAdapter } from '../../../../src/adapters/google';
import type { ChatRequest, Part } from '../../../../src/engine/model/chat';
import type { StreamEvent } from '../../../../src/engine/model/stream';
import { World } from './client';
import { decisionOf, type Corpus, type CorpusEntry, type CorpusPart, type CorpusReply } from './corpus';
import type { Step } from './fakeAgent';

/**
 * Chats captured from real clients (`scripts/corpus-from-dumps.mts`), replayed against the
 * engine with an agent that gives each request the reply the real one gave. The engine must
 * continue, fork or start afresh exactly where the live server did.
 */
const CORPUS = path.resolve(__dirname, '..', '..', '..', 'fixtures', 'corpus');
const ADAPTERS = new Map([claudeAdapter, codexAdapter, googleAdapter].map(adapter => [adapter.id, adapter]));
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-corpus-'));

afterAll(() => {
	try {
		fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	} catch {
		// Left to the temp folder's own clean-up.
	}
});

describe('the captured chats', () => {
	for (const file of fs.readdirSync(CORPUS).filter(name => name.endsWith('.json')).sort()) {
		it(`get the decisions the live server made in ${file}`, async () => {
			const corpus = JSON.parse(fs.readFileSync(path.join(CORPUS, file), 'utf8')) as Corpus;
			const adapter = ADAPTERS.get(corpus.agent);
			if (!adapter) {
				throw new Error(`${file} was captured from ${corpus.agent}, which has no adapter`);
			}
			const world = new World(adapter, storageDir);
			const replay: Step[] = [];
			world.agent.replay = replay;
			// The ids the live server issued, to the ones this engine issued for the same replies.
			const issued = new Map<string, string>();
			const decisions: string[] = [];
			try {
				for (const [index, entry] of corpus.entries.entries()) {
					replay.push(stepOf(entry.reply, index));
					const from = world.lines.length;
					const events: StreamEvent[] = [];
					await world.service.respond(requestOf(entry, issued), event => events.push(event), new AbortController().signal);
					decisions.push(`${entry.at} ${decisionOf(world.lines.slice(from))}`);
					expect(replay, `${entry.at} did not reach the agent`).toEqual([]);
					const calls = events.flatMap(event => event.type === 'tool-call' ? [event.callId] : []);
					expect(calls.length, `${entry.at} handed over another number of calls`).toBe(entry.reply?.calls?.length ?? 0);
					entry.reply?.calls?.forEach((call, at) => issued.set(call.callId, calls[at]));
				}
			} finally {
				await world.close();
			}
			expect(decisions).toEqual(corpus.entries.map(entry => `${entry.at} ${entry.decision}`));
		});
	}
});

function stepOf(reply: CorpusReply | null, index: number): Step {
	if (!reply) {
		return { say: `reply ${index}, which the client did not keep` };
	}
	if (reply.calls) {
		return { calls: reply.calls.map(call => call.name), ...(reply.text ? { before: reply.text } : {}) };
	}
	return { say: reply.text ?? '' };
}

function requestOf(entry: CorpusEntry, issued: ReadonlyMap<string, string>): ChatRequest {
	const idOf = (callId: string): string => {
		if (!callId.startsWith('acp-hub-')) {
			return callId;
		}
		const id = issued.get(callId);
		if (!id) {
			throw new Error(`${entry.at} holds ${callId}, which the replay never issued`);
		}
		return id;
	};
	const partOf = (part: CorpusPart): Part => {
		switch (part.type) {
			case 'text':
				return part;
			case 'image':
				return { type: 'image', mimeType: part.mimeType, data: new TextEncoder().encode(part.data) };
			case 'tool-call':
				return { type: 'tool-call', callId: idOf(part.callId), name: part.name, input: {} };
			case 'tool-result':
				return { type: 'tool-result', callId: idOf(part.callId), content: [{ type: 'text', text: part.content }], ...(part.isError ? { isError: true } : {}) };
		}
	};
	return {
		...entry.request,
		tools: entry.request.tools.map(name => ({ name, description: name, inputSchema: {} })),
		messages: entry.request.messages.map(message => ({ role: message.role, parts: message.parts.map(partOf) })),
	};
}
