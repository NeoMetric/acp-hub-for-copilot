/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * How Copilot wraps what the user says, and how the extension tidies it before the server
 * sees it. The server forwards user text as it comes and knows none of these tags, so the
 * agent receives what the extension makes of them. Plain string functions, so the tests
 * can run them without the editor.
 */

/** What Copilot wraps the words of the user in. */
const USER_REQUEST = /<userRequest>([\s\S]*?)<\/userRequest>/;
/** What the user attached to the message. */
const ATTACHMENTS = /<attachments>[\s\S]*?<\/attachments>/;
/**
 * What Copilot knows about this turn alone: the clock, the files that changed, the todo
 * list, the terminal, the open editor, and the reminders it repeats next to the request.
 * The agent has no other way to see it, and it is only ever sent with the turn it belongs to.
 */
const TURN_STATE = /<(context|editorContext|reminderInstructions|toolReferences|notebookFormatInstructions)>[\s\S]*?<\/\1>/g;
/** The instructions of the user and of the mode, which reach the agent apart from the messages. */
export const CUSTOM_INSTRUCTIONS = /(?:^[^\n<]*user provided coding instructions[^\n]*\r?\n)?<instructions>[\s\S]*?<\/instructions>|<modeInstructions>[\s\S]*?<\/modeInstructions>/gm;
/** Reminders Copilot adds to a user message, such as the tools or guidance in force. */
export const SYSTEM_REMINDERS = /<system_reminder>[\s\S]*?<\/system_reminder>\s*/g;
/** What the editor had selected or open when the message was sent; it changes with the cursor, not with what was said. */
export const IDE_CONTEXT = /<(ide_selection|ide_opened_file)>[\s\S]*?<\/\1>\s*/g;

/**
 * What the user actually said, with the state of the turn it belongs to. Copilot wraps a
 * request in context of its own (the environment, the layout of the workspace, the memory it
 * loaded); the agent has its own for those, so only the request, its attachments and the
 * turn's state are kept. A message that carries only context, as Copilot sends it ahead of
 * the first request, comes out empty, and one with no request loses its instructions alone.
 */
export function promptTextOf(text: string): string {
	const request = USER_REQUEST.exec(text);
	if (!request) {
		// The instructions of the user and of the mode reach the agent through `instructionsOf`.
		const withoutInstructions = text.replace(CUSTOM_INSTRUCTIONS, '');
		return withoutInstructions === text ? text : withoutInstructions.trim();
	}
	const kept: string[] = [];
	// Native puts what the user attached first, then the state of the turn, then the request.
	kept.push(ATTACHMENTS.exec(text)?.[0] ?? '');
	kept.push(...[...text.matchAll(TURN_STATE)].map(match => match[0]));
	kept.push(request[1].trim());
	return kept.filter(part => part).join('\n\n');
}

/**
 * The instructions of the user and of the mode in the user messages of a request, each once
 * however many messages repeat it. Copilot renders them afresh for every request; the server
 * sends them to the session once, and again whenever their text changes.
 */
export function instructionsOf(userTexts: readonly string[]): string | undefined {
	const parts: string[] = [];

	for (const raw of userTexts) {
		// What the user attached is not an instruction of Copilot's, even when it contains the tag.
		const text = raw.replace(new RegExp(ATTACHMENTS.source, 'g'), '');
		for (const match of text.matchAll(CUSTOM_INSTRUCTIONS)) {
			const part = match[0].trim();
			if (!parts.includes(part)) {
				parts.push(part);
			}
		}
	}

	return parts.length === 0 ? undefined : parts.join('\n\n');
}

/** A user message of the request as the server would read its words: its text parts joined, and whether it has nothing else. */
export interface UserWords {
	readonly text: string;
	readonly textOnly: boolean;
}

/** What the extension sends for a request's user messages. */
export interface TidiedRequest {
	/** The text each message is sent with, by index; undefined for a message that carries no words of the user. */
	readonly texts: ReadonlyArray<string | undefined>;
	readonly instructions: string | undefined;
	/** How many reminder-only messages end the request; Copilot leaves them out of the next one. */
	readonly transientTail: number;
}

/**
 * Tidies the user messages of a request: each keeps its place with the text the agent reads,
 * the instructions travel apart, and the reminders that end it are counted.
 * `messages` holds, by index, the words of each user message, or undefined for any other.
 */
export function tidyRequest(messages: ReadonlyArray<UserWords | undefined>): TidiedRequest {
	let transientTail = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const words = messages[index];
		if (!words || !words.textOnly || !isReminderOnly(words.text)) {
			break;
		}
		transientTail++;
	}
	return {
		texts: messages.map(words => words === undefined ? undefined : promptTextOf(words.text)),
		instructions: instructionsOf(messages.flatMap(words => words === undefined ? [] : [words.text])),
		transientTail,
	};
}

/**
 * Whether a user message holds nothing but reminders. While tools are deferred, Copilot ends a
 * request with such a message listing them, and leaves it out of the next request.
 */
export function isReminderOnly(text: string): boolean {
	return text.includes('<system_reminder>') && text.replace(SYSTEM_REMINDERS, '').trim().length === 0;
}
