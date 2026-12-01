/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ToolCard } from './render';

const TERMINAL_TOOL = 'run_in_terminal';

/** The command a card ran and what it printed, for a card that is a terminal call; otherwise undefined. The output is in terminal line ends. */
export function terminalOf(card: ToolCard): { command: string; output?: string } | undefined {
	if (card.clientTool !== TERMINAL_TOOL && card.kind !== 'execute') {
		return undefined;
	}
	const command = card.input?.command;
	if (typeof command !== 'string' || command.length === 0) {
		return undefined;
	}
	return card.output === undefined ? { command } : { command, output: unfenced(card.output).replace(/\r?\n/g, '\r\n') };
}

/** The text inside one code fence that wraps the whole of it, or the text as it is. */
function unfenced(text: string): string {
	return /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text;
}

/**
 * The tool card of a run's tool call, as the chat shows it; the same id updates the card in place.
 * A history part is complete and not updated, and leaves partial updates off: the editor drops the
 * presentation of a part that allows them.
 */
export function toolPartOf(card: ToolCard, options: { history?: boolean } = {}): vscode.ChatToolInvocationPart {
	const part = new vscode.ChatToolInvocationPart(card.kind, card.id);
	part.invocationMessage = card.title;
	part.pastTenseMessage = card.title;
	part.isConfirmed = true;
	part.isComplete = card.status === 'completed' || card.status === 'failed';
	part.isError = card.status === 'failed';
	if (!options.history) {
		part.enablePartialUpdate = true;
	}
	const terminal = terminalOf(card);
	if (terminal) {
		part.toolSpecificData = {
			commandLine: { original: terminal.command },
			language: process.platform === 'win32' ? 'powershell' : 'bash',
			...(terminal.output === undefined ? {} : { output: { text: terminal.output } }),
		};
	} else if (card.clientTool !== undefined) {
		part.invocationMessage = `Running \`${card.clientTool}\``;
		part.pastTenseMessage = `Ran \`${card.clientTool}\``;
		part.toolSpecificData = { input: JSON.stringify(card.input ?? {}, null, 2), output: card.output ?? '' };
	}
	if (card.parentToolCallId !== undefined) {
		part.subAgentInvocationId = card.parentToolCallId;
	} else if (card.subagent) {
		const description = stringOf(card.input?.description);
		const data = new vscode.ChatSubagentToolInvocationData(description, card.subagent.name, stringOf(card.input?.prompt), card.status === 'completed' || card.status === 'failed' ? card.output : undefined);
		if (card.subagent.model !== undefined) {
			data.modelName = card.subagent.model;
		}
		part.toolSpecificData = data;
		if (description !== undefined) {
			part.invocationMessage = description;
			part.pastTenseMessage = description;
		}
	}
	return part;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

type EditPart = vscode.ChatToolInvocationPart | vscode.ChatResponseMarkdownPart | vscode.ChatResponseCodeblockUriPart | vscode.ChatResponseTextEditPart;

/**
 * The parts that show a tool call that edited files. When every file has the id the editor gave its
 * edit, they are drawn as the editor draws its own edits, so each one has Keep and Undo; otherwise
 * the tool card says which files were edited.
 */
export function editPartsOf(card: ToolCard, files: ReadonlyArray<{ path: string; editId?: string }>): EditPart[] {
	if (files.length === 0 || files.some(file => file.editId === undefined)) {
		const part = toolPartOf(card, { history: true });
		part.pastTenseMessage = files.length > 0 ? `Edited ${files.map(file => path.basename(file.path)).join(', ')}` : card.title;
		return [part];
	}
	const hidden = toolPartOf(card, { history: true });
	hidden.presentation = 'hidden';
	const parts: EditPart[] = [hidden];
	for (const file of files) {
		const uri = vscode.Uri.file(file.path);
		parts.push(
			new vscode.ChatResponseMarkdownPart('\n````\n'),
			new vscode.ChatResponseCodeblockUriPart(uri, true, file.editId),
			new vscode.ChatResponseTextEditPart(uri, []),
			new vscode.ChatResponseTextEditPart(uri, true),
			new vscode.ChatResponseMarkdownPart('\n````\n'),
		);
	}
	return parts;
}
