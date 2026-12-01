/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunContentBlockWire, RunLogWire } from '../../http/wire';

const HEADER = 'This conversation continues from an earlier session. What was said so far:';
const MAX_CHARS = 40_000;

/** What was said in earlier runs, to open a new run with; undefined when nothing was said. */
export function transcriptOf(logs: readonly RunLogWire[]): string | undefined {
	const blocks: string[] = [];
	for (const log of logs) {
		const turns = new Map<number, { prompt: string; prompted: boolean; answer: string }>();
		for (const entry of log.entries) {
			let turn = turns.get(entry.turn);
			if (!turn) {
				turn = { prompt: '', prompted: false, answer: '' };
				turns.set(entry.turn, turn);
			}
			if (entry.type === 'prompt') {
				// Only the first prompt of a turn is the user's; a later one is the hub telling the agent something.
				if (!turn.prompted) {
					turn.prompted = true;
					turn.prompt = promptTextOf(entry.prompt);
				}
			} else if (entry.type === 'update' && entry.update.sessionUpdate === 'agent_message_chunk') {
				const content = entry.update.content as { type?: unknown; text?: unknown } | undefined;
				if (content?.type === 'text' && typeof content.text === 'string') {
					turn.answer += content.text;
				}
			}
		}
		for (const turn of turns.values()) {
			blocks.push(`User: ${turn.prompt}\nAgent: ${turn.answer}`);
		}
	}
	if (blocks.length === 0) {
		return undefined;
	}
	const room = MAX_CHARS - HEADER.length;
	let kept = blocks;
	while (kept.length > 1 && joined(kept).length > room) {
		kept = kept.slice(1);
	}
	let body = joined(kept);
	if (body.length > room) {
		body = body.slice(body.length - room);
	}
	return `${HEADER}${body}`;
}

function joined(blocks: readonly string[]): string {
	return blocks.map(block => `\n\n${block}`).join('');
}

/** The words of a prompt, one line per block. */
export function promptTextOf(blocks: readonly RunContentBlockWire[]): string {
	return blocks.map(textOfBlock).join('\n');
}

function textOfBlock(block: RunContentBlockWire): string {
	switch (block.type) {
		case 'text':
			return block.text;
		case 'resource_link':
			return `${block.name}: ${block.uri}`;
		case 'resource':
			return `${block.resource.uri}\n${block.resource.text}`;
		case 'image':
			return '[image]';
	}
}
