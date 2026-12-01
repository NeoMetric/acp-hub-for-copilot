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
	/** The latest raw input of the call. */
	input?: Record<string, unknown>;
	/** The client tool the call is for, when it is for one. */
	clientTool?: string;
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

/** The kinds of tool call whose card gives way to the editor's own entry when the call edited a file. */
const EDIT_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

/**
 * Turns the ACP session updates of a run into calls on a surface. A live renderer draws a turn as
 * it happens: the editor draws a client tool's call itself, and an edit's card is held back until
 * the call ends, then dropped when the call edited a file. Any other renderer draws every card.
 */
export class RunRenderer {

	private readonly cards = new Map<string, ToolCard>();
	private readonly editedCalls = new Set<string>();
	private readonly drawn = new Set<string>();

	constructor(private readonly surface: RunSurface, private readonly options: { readonly live: boolean } = { live: false }) { }

	/** Notes that the tool call edited a file, so its card is not drawn. */
	edited(toolCallId: string): void {
		this.editedCalls.add(toolCallId);
	}

	/** Draws each held edit card that is still waiting, in its last state; call it when the turn's stream has ended. */
	finish(): void {
		if (!this.options.live) {
			return;
		}
		for (const card of this.cards.values()) {
			if (EDIT_KINDS.has(card.kind) && !this.editedCalls.has(card.id) && !this.drawn.has(card.id)) {
				this.drawn.add(card.id);
				this.surface.toolCard(card, true);
			}
		}
	}

	/** Applies one `update` event; other event types are ignored here. `clientTool` is set when the call is for one of the client's tools. */
	update(update: Record<string, unknown>, clientTool?: string): void {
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
				if (!(this.options.live && clientTool !== undefined)) {
					this.card(update, clientTool);
				}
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

	private card(update: Record<string, unknown>, clientTool: string | undefined): void {
		const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
		if (id === undefined) {
			return;
		}
		let card = this.cards.get(id);
		let first = card === undefined || update.sessionUpdate === 'tool_call';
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
		const input = update.rawInput;
		if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
			card.input = input as Record<string, unknown>;
		}
		if (clientTool !== undefined) {
			card.clientTool = clientTool;
		}
		const output = outputOf(update.content);
		if (output !== undefined) {
			card.output = output;
		}
		if (this.options.live && EDIT_KINDS.has(card.kind)) {
			if (this.editedCalls.has(id) || this.drawn.has(id) || (card.status !== 'completed' && card.status !== 'failed')) {
				return;
			}
			this.drawn.add(id);
			first = true;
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
