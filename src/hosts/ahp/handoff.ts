/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { HandoffOptions } from '../../engine/agentRuns/handoffOptions';
import type { ResponsePart, Turn } from './protocol';

export const HANDOFF_FRAMING = 'The conversation so far in this chat, held with another assistant (oldest first):';

interface ToolCall {
	toolName?: string;
	toolInput?: unknown;
	content?: Array<{ type?: string; text?: string }>;
	status?: string;
}

function resultTextOf(call: ToolCall): string {
	return (call.content ?? []).map(item => item.type === 'text' && typeof item.text === 'string' ? item.text : '').filter(text => text.length > 0).join('\n').trim();
}

/** The lines the assistant's side of one turn makes: its words, then what its tools did. */
function assistantLines(parts: readonly ResponsePart[], full: boolean): string[] {
	const lines: string[] = [];
	const text = parts.map(part => part.kind === 'markdown' ? String(part.content) : '').join('').trim();
	if (text.length > 0) {
		lines.push(text);
	}
	const calls = parts.flatMap(part => part.kind === 'toolCall' ? [part.toolCall as unknown as ToolCall] : []);
	if (full) {
		for (const call of calls) {
			lines.push(`[tool call ${call.toolName ?? 'tool'}: ${typeof call.toolInput === 'string' ? call.toolInput : JSON.stringify(call.toolInput ?? {})}]`);
			if (call.status === 'completed') {
				const output = resultTextOf(call);
				lines.push(output.length > 0 ? `[tool result: ${output}]` : '[tool result: no text]');
			}
		}
	} else if (calls.length > 0) {
		lines.push(`[called tools: ${calls.map(call => call.toolName ?? 'tool').join(', ')}]`);
		if (calls.some(call => call.status === 'completed')) {
			lines.push('[tool results omitted]');
		}
	}
	return lines;
}

/**
 * The conversation of a chat's finished turns as one text, for an agent that did not take part in it;
 * `undefined` when there is nothing to say. In compact mode the newest entries win when the budget runs out.
 */
export function handoffOf(turns: readonly Turn[], options: HandoffOptions): string | undefined {
	const full = options.detail === 'full';
	const entries: string[] = [];
	for (const turn of turns) {
		const user = turn.message.text.trim();
		if (user.length > 0) {
			entries.push(`User: ${user}`);
		}
		const lines = assistantLines(turn.responseParts, full);
		if (lines.length > 0) {
			entries.push(`Assistant: ${lines.join('\n')}`);
		}
	}
	const kept: string[] = full ? entries : [];
	if (!full) {
		let used = 0;
		for (let index = entries.length - 1; index >= 0; index--) {
			const remaining = options.maxCharacters - used;
			if (remaining <= 0) {
				break;
			}
			const entry = entries[index];
			// An entry that does not fit keeps its end, where the latest words are.
			const fitted = entry.length > remaining ? `…${entry.slice(entry.length - remaining + 1)}` : entry;
			kept.unshift(fitted);
			used += fitted.length;
		}
	}
	if (kept.length === 0) {
		return undefined;
	}
	return [HANDOFF_FRAMING, '<conversation_so_far>', kept.join('\n\n'), '</conversation_so_far>'].join('\n');
}
