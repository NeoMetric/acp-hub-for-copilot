/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunEventWire } from '../../http/wire';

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
	/** What a call that starts a subagent is; set on the card that stands for the subagent. */
	subagent?: { name?: string; model?: string };
	/** The card of the subagent this call is a step of; always the top one, as a card nests one level deep. */
	parentToolCallId?: string;
}

/** What the stream says of an update besides the update itself. */
export interface UpdateMeta {
	/** The hub tool the update's call is for. */
	readonly hubTool?: string;
	/** The call of a native subagent this update's call belongs to. */
	readonly parentToolCallId?: string;
	readonly subagent?: { name?: string; model?: string };
	/** Set when the update is an event of a subagent's own run: its id, and the parent's call that started it. */
	readonly child?: ChildScope;
}

/** The subagent run an update is of. */
export interface ChildScope {
	readonly agentId: string;
	/** The call of the stream's own run that started the outermost subagent, whose card holds the tree. */
	readonly toolCallId?: string | undefined;
	/** The card of the call that started this very run; the same as `toolCallId` for a child of the stream's own run. */
	readonly taskCardId?: string | undefined;
}

/** The id a card of a subagent's run is kept under, apart from the call ids of the parent's run. */
export function childCardId(agentId: string, toolCallId: string): string {
	return `${agentId}:${toolCallId}`;
}

/** What an `update` event says of its call besides the update itself. */
export function metaOf(event: Extract<RunEventWire, { type: 'update' }>, child: UpdateMeta['child']): UpdateMeta {
	return {
		...(event.hubTool === undefined ? {} : { hubTool: event.hubTool }),
		...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
		...(event.subagent === undefined ? {} : { subagent: event.subagent }),
		...(child === undefined ? {} : { child }),
	};
}

/**
 * The event inside any `child` wrappers. `child` names the run the event is of, which answers its
 * requests, and the call of this stream's own run that started the outermost subagent, which holds
 * the whole subagent tree as one card.
 */
export function unwrapChild(event: RunEventWire): { event: RunEventWire; child?: ChildScope } {
	let child: ChildScope | undefined;
	while (event.type === 'child') {
		// The call that started this run is in the enclosing run's id space, unless that run is the stream's own.
		const taskCardId = child ? (event.toolCallId === undefined ? undefined : childCardId(child.agentId, event.toolCallId)) : event.toolCallId;
		child = { agentId: event.agentId, toolCallId: child ? child.toolCallId : event.toolCallId, taskCardId };
		event = event.event;
	}
	return child ? { event, child } : { event };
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

/** The hub tools, other than `task`, that act on a subagent by its id. */
const AGENT_TOOLS: readonly string[] = ['read_agent', 'write_agent', 'list_agents', 'stop_agent'];

const BACKGROUND_STARTED = /^Agent started in background with agent_id: (\S+?)\.?$/m;

function agentTitleOf(tool: string, name: string | undefined): string {
	switch (tool) {
		case 'read_agent': return name ? `Read agent \`${name}\`` : 'Read agent';
		case 'write_agent': return name ? `Message to \`${name}\`` : 'Message to agent';
		case 'stop_agent': return name ? `Stop \`${name}\`` : 'Stop agent';
		default: return 'List agents';
	}
}

/**
 * Turns the ACP session updates of a run into calls on a surface. A live renderer draws a turn as
 * it happens: the editor draws a client tool's call itself, and an edit's card is held back until
 * the call ends, then dropped when the call edited a file. Any other renderer draws every card.
 * The steps of a subagent are cards that name the subagent's card as their parent; its text is not drawn.
 */
export class RunRenderer {

	private readonly cards = new Map<string, ToolCard>();
	private readonly editedCalls = new Set<string>();
	private readonly drawn = new Set<string>();
	/** The subagent tool each card of the other subagent tools is. */
	private readonly agentTools = new Map<string, string>();
	private readonly agentNames: Map<string, string>;

	/** `agentNames` holds the names of the subagents seen, by id; share it to name them across renderers. */
	constructor(private readonly surface: RunSurface, private readonly options: { readonly live: boolean; readonly agentNames?: Map<string, string> } = { live: false }) {
		this.agentNames = options.agentNames ?? new Map();
	}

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
	update(update: Record<string, unknown>, clientTool?: string, meta: UpdateMeta = {}): void {
		switch (update.sessionUpdate) {
			case 'agent_message_chunk': {
				const text = textOf(update.content);
				if (text && !meta.child) {
					this.surface.markdown(text);
				}
				return;
			}
			case 'agent_thought_chunk': {
				const text = textOf(update.content);
				if (text && !meta.child) {
					this.surface.thinking(text);
				}
				return;
			}
			case 'tool_call':
			case 'tool_call_update':
				if (!(this.options.live && clientTool !== undefined)) {
					this.card(update, clientTool, meta);
				}
				return;
			case 'plan':
				if (Array.isArray(update.entries) && !meta.child) {
					this.surface.plan((update.entries as Array<Record<string, unknown>>).map(entry => ({ content: String(entry.content ?? ''), status: String(entry.status ?? 'pending') })));
				}
				return;
			default:
				return;
		}
	}

	private card(update: Record<string, unknown>, clientTool: string | undefined, meta: UpdateMeta): void {
		const callId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
		if (callId === undefined) {
			return;
		}
		const id = meta.child ? childCardId(meta.child.agentId, callId) : callId;
		let card = this.cards.get(id);
		let first = card === undefined || update.sessionUpdate === 'tool_call';
		if (!card) {
			card = { id, title: '', kind: 'other', status: 'pending' };
			const parent = meta.child ? meta.child.toolCallId : meta.parentToolCallId;
			if (parent !== undefined) {
				card.parentToolCallId = this.cards.get(parent)?.parentToolCallId ?? parent;
			}
			this.cards.set(id, card);
		}
		if (typeof update.title === 'string' && update.title.length > 0) {
			card.title = update.title;
		}
		if (meta.hubTool !== undefined && AGENT_TOOLS.includes(meta.hubTool) && !this.agentTools.has(id)) {
			this.agentTools.set(id, meta.hubTool);
		}
		if (meta.subagent) {
			card.subagent = { ...card.subagent, ...meta.subagent };
		}
		if (meta.child && !this.agentNames.has(meta.child.agentId)) {
			const task = meta.child.taskCardId ?? meta.child.toolCallId;
			const name = task === undefined ? undefined : this.cards.get(task)?.subagent?.name;
			if (name !== undefined) {
				this.agentNames.set(meta.child.agentId, name);
			}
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
			const started = card.subagent?.name !== undefined ? BACKGROUND_STARTED.exec(output)?.[1] : undefined;
			if (started !== undefined && !this.agentNames.has(started)) {
				this.agentNames.set(started, card.subagent!.name!);
			}
		}
		const agentTool = this.agentTools.get(id);
		if (agentTool !== undefined) {
			const agent = card.input?.agent_id;
			card.title = agentTitleOf(agentTool, typeof agent === 'string' ? this.agentNames.get(agent) ?? agent : undefined);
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
