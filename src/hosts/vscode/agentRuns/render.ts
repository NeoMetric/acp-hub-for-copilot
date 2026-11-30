/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export interface ToolCard {
	readonly id: string;
	title: string;
	kind: string;
	status: 'pending' | 'in_progress' | 'completed' | 'failed';
	output?: string;
}

/** Where a run's events are drawn; the chat response stream binds to it. */
export interface RunSurface {
	markdown(text: string): void;
	thinking(text: string): void;
	/** `first` is true on the tool call, and false on each update of it. */
	toolCard(card: ToolCard, first: boolean): void;
	plan(entries: ReadonlyArray<{ content: string; status: string }>): void;
}

const STATUSES: readonly ToolCard['status'][] = ['pending', 'in_progress', 'completed', 'failed'];

/** Turns the ACP session updates of a run into calls on a surface. */
export class RunRenderer {

	private readonly cards = new Map<string, ToolCard>();

	constructor(private readonly surface: RunSurface) { }

	/** Applies one `update` event; other event types are ignored here. */
	update(update: Record<string, unknown>): void {
		switch (update.sessionUpdate) {
			case 'agent_message_chunk': {
				const text = textOf(update.content);
				if (text) {
					this.surface.markdown(text);
				}
				return;
			}
			case 'agent_thought_chunk': {
				const text = textOf(update.content);
				if (text) {
					this.surface.thinking(text);
				}
				return;
			}
			case 'tool_call':
			case 'tool_call_update':
				this.card(update);
				return;
			case 'plan':
				if (Array.isArray(update.entries)) {
					this.surface.plan((update.entries as Array<Record<string, unknown>>).map(entry => ({ content: String(entry.content ?? ''), status: String(entry.status ?? 'pending') })));
				}
				return;
			default:
				return;
		}
	}

	private card(update: Record<string, unknown>): void {
		const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
		if (id === undefined) {
			return;
		}
		let card = this.cards.get(id);
		const first = card === undefined || update.sessionUpdate === 'tool_call';
		if (!card) {
			card = { id, title: '', kind: 'other', status: 'pending' };
			this.cards.set(id, card);
		}
		if (typeof update.title === 'string' && update.title.length > 0) {
			card.title = update.title;
		}
		if (typeof update.kind === 'string') {
			card.kind = update.kind;
		}
		if (STATUSES.includes(update.status as ToolCard['status'])) {
			card.status = update.status as ToolCard['status'];
		}
		const output = outputOf(update.content);
		if (output !== undefined) {
			card.output = output;
		}
		this.surface.toolCard(card, first);
	}
}

/** The text of a content block. */
function textOf(content: unknown): string | undefined {
	const block = content as { type?: unknown; text?: unknown } | undefined;
	return block?.type === 'text' && typeof block.text === 'string' ? block.text : undefined;
}

/** The text of a tool call's content list, joined; undefined when it has none. */
function outputOf(content: unknown): string | undefined {
	if (!Array.isArray(content)) {
		return undefined;
	}
	const texts = (content as Array<Record<string, unknown>>).flatMap(item => {
		const text = item.type === 'content' ? textOf(item.content) : textOf(item);
		return text === undefined ? [] : [text];
	});
	return texts.length > 0 ? texts.join('\n') : undefined;
}
