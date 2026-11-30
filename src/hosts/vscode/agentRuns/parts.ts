/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';
import type { ToolCard } from './render';

/** The tool card of a run's tool call, as the chat shows it; the same id updates the card in place. */
export function toolPartOf(card: ToolCard): vscode.ChatToolInvocationPart {
	const part = new vscode.ChatToolInvocationPart(card.kind, card.id);
	part.invocationMessage = card.title;
	part.pastTenseMessage = card.title;
	part.isConfirmed = true;
	part.isComplete = card.status === 'completed' || card.status === 'failed';
	part.isError = card.status === 'failed';
	part.enablePartialUpdate = true;
	return part;
}
