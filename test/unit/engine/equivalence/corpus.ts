/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Shared by the corpus test and `scripts/corpus-from-dumps.mts`, which Node runs without a
// build: keep this file free of imports other than types.

/** A part of a captured request with its text, images and inputs replaced by placeholders. */
export type CorpusPart =
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'image'; readonly mimeType: string; readonly data: string }
	| { readonly type: 'tool-call'; readonly callId: string; readonly name: string }
	| { readonly type: 'tool-result'; readonly callId: string; readonly content: string; readonly isError?: boolean };

export interface CorpusMessage {
	readonly role: 'system' | 'user' | 'assistant';
	readonly parts: readonly CorpusPart[];
}

export interface CorpusRequest {
	readonly chatId: string;
	readonly cwd: string;
	readonly messages: readonly CorpusMessage[];
	/** Only the names; a definition is the same placeholder for every tool. */
	readonly tools: readonly string[];
	readonly model?: string;
	readonly effort?: string;
	readonly systemPrompt?: ReadonlyArray<{ readonly id: string; readonly text: string; readonly label?: string; readonly kind?: 'fixed' | 'chat' }>;
	readonly instructions?: string;
	readonly transientTail?: number;
}

/** What the agent answered a request with, as a later request of the capture shows it. */
export interface CorpusReply {
	readonly text?: string;
	/** The hub call ids the real server issued, in order of issue. */
	readonly calls?: ReadonlyArray<{ readonly callId: string; readonly name: string }>;
}

export interface CorpusEntry {
	/** The dump's time stamp, to find the request in the capture. */
	readonly at: string;
	readonly request: CorpusRequest;
	/** Null when no later request kept the reply, as after a stop or a retry. */
	readonly reply: CorpusReply | null;
	/** What the real server did, read from its log by `decisionOf`. */
	readonly decision: string;
}

export interface Corpus {
	readonly agent: string;
	readonly entries: readonly CorpusEntry[];
}

/**
 * What the server did with one request, from the lines it logged while answering it:
 * `fork@<messages>`, `resume`, `new`, `results` (answered the pending calls) or `continue`.
 */
export function decisionOf(lines: readonly string[]): string {
	for (const line of lines) {
		const fork = /\[reuse\] Forked \S+ (?:after (\d+) message\(s\) )?into ACP session/.exec(line);
		if (fork) {
			return fork[1] ? `fork@${fork[1]}` : 'fork';
		}
		if (/\[reuse\] Resumed ACP session/.test(line)) {
			return 'resume';
		}
	}
	if (lines.some(line => /Created chat session for /.test(line))) {
		return 'new';
	}
	if (lines.some(line => /Received \d+ tool result\(s\) for the pending turn/.test(line))) {
		return 'results';
	}
	return 'continue';
}
