/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AcpContentBlock, AcpImageBlock, AcpTextBlock } from '../acp/protocol';
import type { ChatMessage, Part } from '../model/chat';
import type { ConfigReader } from '../ports/state';

const USER_REQUEST = /<userRequest>([\s\S]*?)<\/userRequest>/;
const ATTACHMENTS = /<attachments>[\s\S]*?<\/attachments>/;
/**
 * What the host knows about this turn alone: the clock, the files that changed,
 * the todo list, the terminal, the open editor, and the reminders it repeats
 * next to the request. The agent has no other way to see it, and it is only
 * ever sent with the turn it belongs to.
 */
const TURN_STATE = /<(context|editorContext|reminderInstructions|toolReferences|notebookFormatInstructions)>[\s\S]*?<\/\1>/g;
const CUSTOM_INSTRUCTIONS = /(?:^[^\n<]*user provided coding instructions[^\n]*\r?\n)?<instructions>[\s\S]*?<\/instructions>|<modeInstructions>[\s\S]*?<\/modeInstructions>/gm;

/**
 * Takes the sections of its own prompt out of text the engine is about to
 * forward. The engine knows no section of any host's prompt, so the host that
 * wrapped a message around it says how to take it out.
 */
export type StripHostSections = (text: string) => string;

/** For a host whose prompt has no sections of its own, or an embedder that prepares its text itself. */
export const NO_HOST_SECTIONS: StripHostSections = text => text;

/** Concatenated text of a message, ignoring every other part. */
export function textOf(message: ChatMessage): string {
	return message.parts.filter((part): part is Extract<Part, { type: 'text' }> => part.type === 'text').map(part => part.text).join('\n');
}

const imagePartsOf = (message: ChatMessage): Array<Extract<Part, { type: 'image' }>> =>
	message.parts.filter((part): part is Extract<Part, { type: 'image' }> => part.type === 'image');
const toolCallsOf = (message: ChatMessage): Array<Extract<Part, { type: 'tool-call' }>> =>
	message.parts.filter((part): part is Extract<Part, { type: 'tool-call' }> => part.type === 'tool-call');
const toolResultsOf = (message: ChatMessage): Array<Extract<Part, { type: 'tool-result' }>> =>
	message.parts.filter((part): part is Extract<Part, { type: 'tool-result' }> => part.type === 'tool-result');

/**
 * What the user actually said, with the state of the turn it belongs to.
 * The host wraps a request in context of its own (the environment, the layout
 * of the workspace, the memory it loaded); the agent has its own for those, so
 * only the request, its attachments and the turn's state are kept. A message
 * that carries that context without a request, as the host sends it ahead of the
 * first one, comes out empty.
 */
export function promptTextOf(message: ChatMessage, stripHostSections: StripHostSections = NO_HOST_SECTIONS): string {
	const text = textOf(message);
	const request = USER_REQUEST.exec(text);
	if (!request) {
		// The instructions of the user and of the mode reach the agent through `customInstructionsBlock`.
		const withoutContext = stripHostSections(text).replace(CUSTOM_INSTRUCTIONS, '');
		return withoutContext === text ? text : withoutContext.trim();
	}
	const kept: string[] = [];
	// Native puts what the user attached first, then the state of the turn, then the request.
	kept.push(ATTACHMENTS.exec(text)?.[0] ?? '');
	kept.push(...[...text.matchAll(TURN_STATE)].map(match => match[0]));
	kept.push(request[1].trim());
	return kept.filter(part => part).join('\n\n');
}

/**
 * The instructions of the user and of the mode in the user messages of a
 * request, each once however many messages repeat it. The host renders them
 * afresh for every request, so the caller sends the block only when its text
 * differs from the one the session already has.
 */
export function customInstructionsBlock(messages: readonly ChatMessage[]): AcpTextBlock | undefined {
	const parts: string[] = [];

	for (const message of messages) {
		if (message.role !== 'user') {
			continue;
		}
		// What the user attached is not an instruction of the host's, even when it contains the tag.
		const text = textOf(message).replace(new RegExp(ATTACHMENTS.source, 'g'), '');
		for (const match of text.matchAll(CUSTOM_INSTRUCTIONS)) {
			const part = match[0].trim();
			if (!parts.includes(part)) {
				parts.push(part);
			}
		}
	}

	return parts.length === 0 ? undefined : { type: 'text', text: parts.join('\n\n') };
}

/** The image blocks of a message, in the order the images were attached. */
export function imageBlocksOf(message: ChatMessage): AcpImageBlock[] {
	return imagePartsOf(message).map(part => ({
		type: 'image',
		data: Buffer.from(part.data).toString('base64'),
		mimeType: part.mimeType,
	}));
}

/** Hashes of attachments already seen; every request repeats the whole history. */
const imageHashes = new WeakMap<Extract<Part, { type: 'image' }>, string>();

/** A short, stable marker for the images of a message, used to spot changes. */
export function imageFingerprint(message: ChatMessage): string {
	return imagePartsOf(message).map(part => {
		let digest = imageHashes.get(part);
		if (digest === undefined) {
			digest = hashBytes(part.data);
			imageHashes.set(part, digest);
		}
		return `${part.mimeType}:${part.data.length}:${digest}`;
	}).join(',');
}

/** FNV-1a, enough to notice that two attachments differ. */
function hashBytes(bytes: Uint8Array): string {
	let result = 0x811c9dc5;
	for (let index = 0; index < bytes.length; index++) {
		result ^= bytes[index];
		result = Math.imul(result, 0x01000193);
	}
	return (result >>> 0).toString(16);
}

/** Whether the host sent this message as its system prompt rather than as part of the conversation. */
export function isSystemMessage(message: ChatMessage): boolean {
	return message.role === 'system';
}

/**
 * The newest user message that says something. Messages that only carry tool
 * results are skipped, as there is nothing in them to forward as a prompt.
 */
export function lastUserMessageIndex(messages: readonly ChatMessage[]): number {
	let lastUser = -1;

	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== 'user') {
			continue;
		}
		if (lastUser < 0) {
			lastUser = index;
		}
		if (saysSomething(message)) {
			return index;
		}
	}

	return Math.max(lastUser, 0);
}

const saysSomething = (message: ChatMessage): boolean => textOf(message).trim().length > 0 || imagePartsOf(message).length > 0;

/** How every tool call the engine hands a host is named, so a call the host made itself can be told apart. */
export const HUB_CALL_ID_PREFIX = 'acp-hub-';

export const isHubCallId = (callId: string): boolean => callId.startsWith(HUB_CALL_ID_PREFIX);

/** An assistant message that holds calls the engine never handed out and nothing else: the client made them on its own. */
function isClientCall(message: ChatMessage): boolean {
	const calls = toolCallsOf(message);
	return message.role === 'assistant' && calls.length > 0 && textOf(message).trim().length === 0 && calls.every(call => !isHubCallId(call.callId));
}

/**
 * Where the messages the agent has not answered start: right after its last reply. A call the
 * client made on its own is no reply of the agent's, so the results it follows still count.
 */
export function firstMessageAfterReply(messages: readonly ChatMessage[]): number {
	let first = messages.length;

	while (first > 0 && (messages[first - 1].role !== 'assistant' || isClientCall(messages[first - 1]))) {
		first--;
	}

	return first;
}

/**
 * The calls the client made on its own since the agent's last reply, with the messages that carry
 * only their results. It makes them to follow something up, such as reading a background task
 * that finished. The agent never saw them, so they reach it as text.
 */
export function clientCallsOf(messages: readonly ChatMessage[]): ReadonlySet<number> {
	const added = new Set<number>();
	const calls = new Set<string>();

	for (let index = firstMessageAfterReply(messages); index < messages.length; index++) {
		const message = messages[index];
		const results = toolResultsOf(message);
		if (isClientCall(message)) {
			added.add(index);
			for (const call of toolCallsOf(message)) {
				calls.add(call.callId);
			}
		} else if (message.role === 'user' && results.length > 0 && message.parts.length === results.length && results.every(result => calls.has(result.callId))) {
			added.add(index);
		}
	}

	return added;
}

/** What the calls the client made in one message returned, as text for the agent; `calls` collects the calls on the way. */
function clientCallParts(message: ChatMessage, calls: Map<string, Extract<Part, { type: 'tool-call' }>>): Part[] {
	const parts: Part[] = [];
	for (const call of toolCallsOf(message)) {
		calls.set(call.callId, call);
	}
	for (const result of toolResultsOf(message)) {
		const call = calls.get(result.callId);
		const name = call ? `${call.name} ${JSON.stringify(call.input ?? {})}` : 'a tool';
		const output = toolResultText(result).trim();
		parts.push({ type: 'text', text: `The host called ${name} for you after that notice${result.isError === true ? ', and it reported an error' : ''}:${output.length > 0 ? `\n${output}` : ' (it returned no text)'}` });
		parts.push(...result.content.filter((part): part is Extract<Part, { type: 'image' }> => part.type === 'image'));
	}
	return parts;
}

/**
 * What arrived since the agent's last reply besides the results of its calls, in order: what the
 * user or the client said, and the calls the client made on its own. While a turn waits on its
 * calls, all of it joins the turn next to the last result instead of ending it.
 */
export function partsJoiningTurn(messages: readonly ChatMessage[]): Part[] {
	const added = clientCallsOf(messages);
	const calls = new Map<string, Extract<Part, { type: 'tool-call' }>>();
	const parts: Part[] = [];

	for (let index = firstMessageAfterReply(messages); index < messages.length; index++) {
		const message = messages[index];
		if (added.has(index)) {
			parts.push(...clientCallParts(message, calls));
			continue;
		}
		if (message.role !== 'user') {
			continue;
		}
		const text = textOf(message).trim();
		if (text.length > 0) {
			parts.push({ type: 'text', text });
		}
		parts.push(...imagePartsOf(message));
	}

	return parts;
}

/**
 * The first message in `[from, to)` where the user said something, or -1. Past a session's
 * last reply the only such message is normally the newest one, so one further back means
 * another agent answered the chat in between.
 */
export function firstUserWordsIn(messages: readonly ChatMessage[], from: number, to: number): number {
	for (let index = Math.max(from, 0); index < Math.min(to, messages.length); index++) {
		if (messages[index].role === 'user' && saysSomething(messages[index])) {
			return index;
		}
	}

	return -1;
}

/** Whether the messages since the agent's last reply carry a tool result. */
export function carriesToolResults(messages: readonly ChatMessage[]): boolean {
	return messages.slice(firstMessageAfterReply(messages)).some(message => toolResultsOf(message).length > 0);
}

/**
 * Converts chat messages into ACP prompt content blocks.
 *
 * Only user text and images are forwarded: tool calls and tool results are
 * ignored, because the agent runs tools itself over the MCP bridge. The calls
 * the client made on its own are the exception: the agent never ran them, so
 * what they returned is forwarded as text.
 */
export function toAcpContentBlocks(messages: readonly ChatMessage[], stripHostSections: StripHostSections = NO_HOST_SECTIONS): AcpContentBlock[] {
	const blocks: AcpContentBlock[] = [];
	const added = clientCallsOf(messages);
	const calls = new Map<string, Extract<Part, { type: 'tool-call' }>>();

	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (added.has(index)) {
			blocks.push(...clientCallParts(message, calls).map(toContentBlock));
			continue;
		}
		if (message.role !== 'user') {
			continue;
		}

		const text = promptTextOf(message, stripHostSections);
		if (text.trim().length > 0) {
			blocks.push({ type: 'text', text });
		}
		blocks.push(...imageBlocksOf(message));
	}

	return blocks;
}

function toContentBlock(part: Part): AcpContentBlock {
	return part.type === 'image'
		? { type: 'image', data: Buffer.from(part.data).toString('base64'), mimeType: part.mimeType }
		: { type: 'text', text: part.type === 'text' ? part.text : '' };
}

/** Upper bound for a compact restored conversation. Full restoration has no character limits. */
export const TRANSCRIPT_MAX_CHARACTERS = 40_000;

/** Retained for saved settings; compact omits results and full restores them without clipping. */
export const TRANSCRIPT_MAX_TOOL_RESULT_CHARACTERS = 4_000;

export interface TranscriptOptions {
	/** `compact` names the tools that ran; `full` includes all text, arguments and results without clipping. */
	readonly detail: 'compact' | 'full';
	readonly maxCharacters: number;
	readonly maxToolResultCharacters: number;
}

export const DEFAULT_TRANSCRIPT_OPTIONS: TranscriptOptions = {
	detail: 'full',
	maxCharacters: TRANSCRIPT_MAX_CHARACTERS,
	maxToolResultCharacters: TRANSCRIPT_MAX_TOOL_RESULT_CHARACTERS,
};

/** The transcript settings (`acpHub.resume.*`), which apply to every agent. */
export function readTranscriptOptions(config: ConfigReader): TranscriptOptions {
	const positive = (key: string, fallback: number): number => {
		const value = config.get<number>(key);
		return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
	};

	return {
		detail: config.get<string>('resume.transcriptDetail') === 'compact' ? 'compact' : DEFAULT_TRANSCRIPT_OPTIONS.detail,
		maxCharacters: positive('resume.transcriptMaxCharacters', DEFAULT_TRANSCRIPT_OPTIONS.maxCharacters),
		maxToolResultCharacters: positive('resume.transcriptMaxToolResultCharacters', DEFAULT_TRANSCRIPT_OPTIONS.maxToolResultCharacters),
	};
}

function toolResultText(part: Extract<Part, { type: 'tool-result' }>): string {
	return part.content.map(item => item.type === 'text' ? item.text : '').filter(text => text.length > 0).join('\n');
}

/**
 * Renders earlier messages as one text block, for an ACP session that did not
 * live through them: after a window reload, an agent restart, or an edit that
 * rewrote the history. In compact mode, the newest messages win when the budget runs out.
 * `missed` words the framing for a live session that did not answer part of
 * the chat, because the user had another agent answer it.
 */
export function toTranscriptBlock(messages: readonly ChatMessage[], options: TranscriptOptions = DEFAULT_TRANSCRIPT_OPTIONS, missed = false, stripHostSections: StripHostSections = NO_HOST_SECTIONS): AcpTextBlock | undefined {
	const { maxCharacters } = options;
	const full = options.detail === 'full';
	const entries: string[] = [];

	// The host's system prompt comes ahead of the first user message, and the role
	// it carries is not reliably `Assistant`, so everything before that message is
	// left out: the agent has a system prompt of its own and must not receive it.
	const firstUser = messages.findIndex(message => message.role === 'user');
	const history = firstUser < 0 ? [] : messages.slice(firstUser);

	for (const message of history) {
		const lines: string[] = [];

		const text = promptTextOf(message, stripHostSections).trim();
		if (text.length > 0) {
			lines.push(text);
		}

		const calls = toolCallsOf(message);
		const results = toolResultsOf(message);
		if (full) {
			for (const call of calls) {
				lines.push(`[tool call ${call.name}: ${JSON.stringify(call.input ?? {})}]`);
			}
			for (const result of results) {
				const output = toolResultText(result).trim();
				lines.push(output.length > 0 ? `[tool result: ${output}]` : '[tool result: no text]');
			}
		} else {
			if (calls.length > 0) {
				lines.push(`[called tools: ${calls.map(call => call.name).join(', ')}]`);
			}
			if (results.length > 0) {
				lines.push("[tool results omitted]");
			}
		}
		const images = imagePartsOf(message).length;
		if (images > 0) {
			lines.push(`[${images} image(s) omitted]`);
		}

		if (lines.length > 0) {
			const speaker = message.role === 'user' ? "User" : "Assistant";
			entries.push(`${speaker}: ${lines.join('\n')}`);
		}
	}

	const kept: string[] = full ? entries : [];
	if (!full) {
		let used = 0;
		for (let index = entries.length - 1; index >= 0; index--) {
			const remaining = maxCharacters - used;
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

	return {
		type: 'text',
		text: [
			missed
				? "Since your last turn this conversation went on without you: another assistant answered the messages below. What was said (oldest first; you have no other memory of it):"
				: "This conversation started before your current session did. What was said so far (oldest first; you have no other memory of it):",
			missed ? "<conversation_since_your_last_turn>" : "<conversation_so_far>",
			kept.join('\n\n'),
			missed ? "</conversation_since_your_last_turn>" : "</conversation_so_far>",
			"The user's current message follows. Respond only to it, using the conversation above as context.",
		].join('\n'),
	};
}
