/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ChannelStore } from './channels';
import type { StateAction, TerminalState } from './protocol';
import { contentText, type ResultContent, type TranslatorHooks, type TurnContext } from './turns';

/** What the recorder needs of the sessions. */
export interface TerminalSessions {
	sessionOf(chat: string): string | undefined;
	/** Keeps the terminal with the session, so it is stored and goes when the session does. */
	addTerminal(session: string, terminal: string): void;
	persist(session: string): void;
}

interface Running {
	readonly uri: string;
	readonly session: string;
}

/** The text inside one code fence that wraps the whole of it, or the text as it is. */
function unfenced(text: string): string {
	return /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text;
}

const stringOf = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;

function exitCodeOf(update: Record<string, unknown>): number | undefined {
	const output = update.rawOutput;
	if (typeof output !== 'object' || output === null) {
		return undefined;
	}
	const { exitCode, exit_code: snake } = output as { exitCode?: unknown; exit_code?: unknown };
	const code = exitCode ?? snake;
	return typeof code === 'number' ? code : undefined;
}

/**
 * Shows the shell commands of a turn as terminals: each is a channel that holds the command's
 * output once it is known. The terminals are the host's own and take no input from a client.
 */
export class TerminalRecorder implements NonNullable<TranslatorHooks['terminals']> {
	private readonly running = new Map<string, Running>();

	constructor(private readonly channels: ChannelStore, private readonly sessions: TerminalSessions) { }

	start(toolCallId: string, update: Record<string, unknown>, context: TurnContext): ResultContent[] | undefined {
		const session = this.sessions.sessionOf(context.chat);
		if (session === undefined) {
			return undefined;
		}
		const rawInput = update.rawInput as { command?: unknown } | undefined;
		const title = stringOf(rawInput?.command) ?? stringOf(update.title) ?? toolCallId;
		const uri = this.uriOf(context.chat, toolCallId);
		const state = {
			title, content: [], lifecycle: { status: 'running' }, isPty: false,
			claim: { kind: 'session', session, chat: context.chat, turnId: context.turnId, toolCallId },
		} as unknown as TerminalState;
		this.channels.create(uri, 'terminal', state);
		this.sessions.addTerminal(session, uri);
		this.running.set(this.key(context.chat, toolCallId), { uri, session });
		this.sessions.persist(session);
		return [{ type: 'terminal', resource: uri, title, isPty: false }];
	}

	finish(toolCallId: string, update: Record<string, unknown>, context: TurnContext): ResultContent[] | undefined {
		const terminal = this.running.get(this.key(context.chat, toolCallId));
		if (!terminal) {
			return undefined;
		}
		this.running.delete(this.key(context.chat, toolCallId));
		const output = unfenced(contentText(update.content));
		const exitCode = exitCodeOf(update);
		this.exit(terminal, output === '' ? undefined : output.replace(/\r?\n/g, '\r\n'), exitCode);
		const title = this.channels.state<TerminalState>(terminal.uri)?.title ?? toolCallId;
		return [{ type: 'terminal', resource: terminal.uri, title, isPty: false, result: { preview: output, ...(exitCode === undefined ? {} : { exitCode }) } }];
	}

	/** Ends the terminals of a chat that are still running; the turn they belong to is over. */
	release(chat: string): void {
		for (const [key, terminal] of [...this.running]) {
			if (key.startsWith(`${chat}\n`)) {
				this.running.delete(key);
				this.exit(terminal, undefined, undefined);
			}
		}
	}

	private exit(terminal: Running, data: string | undefined, exitCode: number | undefined): void {
		if (!this.channels.has(terminal.uri)) {
			return;
		}
		if (data !== undefined) {
			this.channels.apply(terminal.uri, { type: 'terminal/data', data } as unknown as StateAction);
		}
		this.channels.apply(terminal.uri, { type: 'terminal/exited', ...(exitCode === undefined ? {} : { exitCode }) } as unknown as StateAction);
		this.sessions.persist(terminal.session);
	}

	private key(chat: string, toolCallId: string): string {
		return `${chat}\n${toolCallId}`;
	}

	private uriOf(chat: string, toolCallId: string): string {
		return `ahp-terminal:/${chat.split('/').pop()}/${encodeURIComponent(toolCallId)}`;
	}
}
