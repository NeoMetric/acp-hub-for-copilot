/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { instructionsOf, isReminderOnly, promptTextOf } from '../../src/hosts/vscode/messageTidy';

/**
 * Frozen copies of how the server tidied Copilot's user messages before the extension took it
 * over (`src/engine/chat/messages.ts` at 2.0.0). The agent must receive exactly the same text.
 */
const FROZEN = {
	USER_REQUEST: /<userRequest>([\s\S]*?)<\/userRequest>/,
	ATTACHMENTS: /<attachments>[\s\S]*?<\/attachments>/,
	TURN_STATE: /<(context|editorContext|reminderInstructions|toolReferences|notebookFormatInstructions)>[\s\S]*?<\/\1>/g,
	CUSTOM_INSTRUCTIONS: /(?:^[^\n<]*user provided coding instructions[^\n]*\r?\n)?<instructions>[\s\S]*?<\/instructions>|<modeInstructions>[\s\S]*?<\/modeInstructions>/gm,
	SYSTEM_REMINDERS: /<system_reminder>[\s\S]*?<\/system_reminder>\s*/g,
};

function frozenPromptTextOf(text: string): string {
	const request = FROZEN.USER_REQUEST.exec(text);
	if (!request) {
		const withoutContext = text.replace(FROZEN.CUSTOM_INSTRUCTIONS, '');
		return withoutContext === text ? text : withoutContext.trim();
	}
	const kept: string[] = [];
	kept.push(FROZEN.ATTACHMENTS.exec(text)?.[0] ?? '');
	kept.push(...[...text.matchAll(FROZEN.TURN_STATE)].map(match => match[0]));
	kept.push(request[1].trim());
	return kept.filter(part => part).join('\n\n');
}

function frozenInstructionsOf(userTexts: readonly string[]): string | undefined {
	const parts: string[] = [];
	for (const raw of userTexts) {
		const text = raw.replace(new RegExp(FROZEN.ATTACHMENTS.source, 'g'), '');
		for (const match of text.matchAll(FROZEN.CUSTOM_INSTRUCTIONS)) {
			const part = match[0].trim();
			if (!parts.includes(part)) {
				parts.push(part);
			}
		}
	}
	return parts.length === 0 ? undefined : parts.join('\n\n');
}

function frozenIsReminderOnly(text: string): boolean {
	return text.includes('<system_reminder>') && text.replace(FROZEN.SYSTEM_REMINDERS, '').trim().length === 0;
}

/** User messages as Copilot writes them, each shape the tidying has a branch for. */
const SAMPLES = [
	'<context>\nThe current date and time is 2026-11-30T10:00:01.\n</context>\n<reminderInstructions>\nBe concise.\n</reminderInstructions>\n<userRequest>\nfix the bug\n</userRequest>',
	'<system_reminder>\nTools in force (3).\n</system_reminder>\n<modeInstructions>\nPlan mode.\n</modeInstructions><context>\nnow\n</context>\n<userRequest>\nplan it\n</userRequest>',
	'<attachments>\n<attachment id="a.ts">const x = "<userRequest>";</attachment>\n</attachments>\n<editorContext>\nThe user\'s current file is a.ts.\n</editorContext>\n<userRequest>\nexplain a.ts\n</userRequest>',
	'<toolReferences>\nread\n</toolReferences>\n<notebookFormatInstructions>\ncells\n</notebookFormatInstructions>\n<userRequest>\n  spaced  \n</userRequest>',
	'When generating code, please follow these user provided coding instructions.\n<instructions>\nPrefer small functions.\n</instructions>',
	'<instructions>\nA\n</instructions>\n<modeInstructions>\nB\n</modeInstructions>',
	'<system_notification>\nAgent "helper" finished.\n</system_notification>',
	'<skill-context name="tdd">\nWrite the test first.\n</skill-context>',
	'<system_reminder>\nDeferred tools: search, fetch (4).\n</system_reminder>',
	'<system_reminder>\nA\n</system_reminder>\n<system_reminder>\nB\n</system_reminder>\n',
	'plain words with no tags',
	'',
];

describe('tidying a user message in the extension', () => {
	it('keeps the request, its attachments and the turn\'s state exactly as the server did', () => {
		for (const sample of SAMPLES) {
			expect(promptTextOf(sample), sample).toBe(frozenPromptTextOf(sample));
		}
	});

	it('collects the user\'s and the mode\'s instructions exactly as the server did', () => {
		expect(instructionsOf(SAMPLES)).toBe(frozenInstructionsOf(SAMPLES));
		expect(instructionsOf([SAMPLES[0]])).toBeUndefined();
		expect(instructionsOf([SAMPLES[4], SAMPLES[4], SAMPLES[1]])).toBe(frozenInstructionsOf([SAMPLES[4], SAMPLES[4], SAMPLES[1]]));
	});

	it('knows a reminder-only message as the server did', () => {
		for (const sample of SAMPLES) {
			expect(isReminderOnly(sample), sample).toBe(frozenIsReminderOnly(sample));
		}
	});
});
