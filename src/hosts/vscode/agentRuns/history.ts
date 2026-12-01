/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { RunLogWire } from '../../http/wire';
import { RunRenderer, type RunSurface, type ToolCard } from './render';
import { promptTextOf } from './transcript';

export interface HistoryTurn {
	readonly prompt: string;
	readonly parts: ReadonlyArray<{ kind: 'markdown'; text: string } | { kind: 'tool'; card: ToolCard }>;
}

/**
 * The turns of the given run logs as plain data, in order. A log that could not be read is
 * `undefined`: the result says so, and still holds the turns of the others. Thinking is left out.
 */
export function historyOf(logs: ReadonlyArray<RunLogWire | undefined>): { turns: HistoryTurn[]; missing: boolean } {
	const turns: HistoryTurn[] = [];
	let missing = false;
	for (const log of logs) {
		if (!log) {
			missing = true;
			continue;
		}
		let parts: Array<HistoryTurn['parts'][number]> = [];
		const surface: RunSurface = {
			markdown: text => {
				const last = parts.at(-1);
				if (last?.kind === 'markdown') {
					parts[parts.length - 1] = { kind: 'markdown', text: last.text + text };
				} else {
					parts.push({ kind: 'markdown', text });
				}
			},
			thinking: () => undefined,
			toolCard: (card, first) => {
				if (first) {
					parts.push({ kind: 'tool', card });
				}
			},
			plan: () => undefined,
		};
		const renderer = new RunRenderer(surface);
		let current: number | undefined;
		let prompt = '';
		const finish = (): void => {
			if (current !== undefined) {
				turns.push({ prompt, parts });
			}
			parts = [];
		};
		for (const entry of log.entries) {
			if (entry.turn !== current) {
				finish();
				current = entry.turn;
				prompt = '';
			}
			if (entry.type === 'prompt') {
				prompt = promptTextOf(entry.prompt);
			} else if (entry.type === 'update') {
				renderer.update(entry.update, entry.clientTool);
			}
		}
		finish();
	}
	return { turns, missing };
}
