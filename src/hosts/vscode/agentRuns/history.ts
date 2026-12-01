/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { RunLogWire } from '../../http/wire';
import type { RunItem } from './itemStore';
import { childCardId, RunRenderer, unwrapChild, type RunSurface, type ToolCard } from './render';
import { promptTextOf } from './transcript';

export interface HistoryTurn {
	readonly prompt: string;
	readonly requestId?: string;
	readonly parts: ReadonlyArray<{ kind: 'markdown'; text: string } | { kind: 'tool'; card: ToolCard } | { kind: 'edit'; card: ToolCard; files: Array<{ path: string; editId?: string }> }>;
}

/**
 * The turns of the given run logs as plain data, in order. A log that could not be read is
 * `undefined`: the result says so, and still holds the turns of the others. Thinking is left out.
 */
export function historyOf(logs: ReadonlyArray<RunLogWire | undefined>, edits: RunItem['edits'] = {}): { turns: HistoryTurn[]; missing: boolean } {
	const turns: HistoryTurn[] = [];
	let missing = false;
	const agentNames = new Map<string, string>();
	for (const log of logs) {
		if (!log) {
			missing = true;
			continue;
		}
		let parts: Array<HistoryTurn['parts'][number]> = [];
		let edited = new Map<string, string[]>();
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
		const renderer = new RunRenderer(surface, { live: false, agentNames });
		let current: number | undefined;
		let prompt = '';
		let requestId: string | undefined;
		let prompted = false;
		const finish = (): void => {
			if (current !== undefined) {
				turns.push({ prompt, ...(requestId === undefined ? {} : { requestId }), parts: parts.map(part => part.kind === 'tool' && edited.has(part.card.id) ? { kind: 'edit', card: part.card, files: edited.get(part.card.id)!.map(file => withId(file, edits[part.card.id])) } : part) });
			}
			parts = [];
			edited = new Map();
		};
		for (const entry of log.entries) {
			if (entry.turn !== current) {
				finish();
				current = entry.turn;
				prompt = '';
				requestId = undefined;
				prompted = false;
			}
			if (entry.type === 'prompt') {
				// Only the first prompt of a turn is the user's; a later one is the hub telling the agent something.
				if (!prompted) {
					prompted = true;
					prompt = promptTextOf(entry.prompt);
					requestId = entry.requestId;
				}
			} else {
				const { event, child } = unwrapChild(entry);
				if (event.type === 'update') {
					renderer.update(event.update, event.clientTool, {
						...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
						...(event.subagent === undefined ? {} : { subagent: event.subagent }),
						...(child === undefined ? {} : { child }),
					});
				} else if (event.type === 'edit') {
					const toolCallId = child ? childCardId(child.agentId, event.edit.toolCallId) : event.edit.toolCallId;
					const files = edited.get(toolCallId) ?? [];
					if (!files.includes(event.edit.path)) {
						files.push(event.edit.path);
					}
					edited.set(toolCallId, files);
				}
			}
		}
		finish();
	}
	return { turns, missing };
}

function withId(file: string, stored: ReadonlyArray<{ path: string; editId: string }> | undefined): { path: string; editId?: string } {
	const editId = stored?.find(candidate => candidate.path === file)?.editId;
	return editId === undefined ? { path: file } : { path: file, editId };
}
