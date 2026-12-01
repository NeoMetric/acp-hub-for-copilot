/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { AHP_ROUTE } from '../http/wire';

import type {
	ActionEnvelope, AgentInfo, ChatState, Customization, Message, ResponsePart, RootState,
	SessionConfigSchema, SessionState, SessionSummary, StateAction, TerminalState, ToolCallState,
	ToolDefinition, Turn
} from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };

export type {
	ActionEnvelope, AgentInfo, ChatState, Customization, Message, ResponsePart, RootState,
	SessionConfigSchema, SessionState, SessionSummary, StateAction, TerminalState, ToolCallState,
	ToolDefinition, Turn
};

export const AHP_PATH = AHP_ROUTE;

/** The channel of the root state. */
export const ROOT = 'ahp-root://';

export const SUPPORTED_VERSIONS: readonly string[] = ['1.1.0'];

type Log = (message: string) => void;

/** The package's pure reducers, one per channel kind. */
export interface Reducers {
	root(state: RootState, action: never, log?: Log): RootState;
	session(state: SessionState, action: never, log?: Log): SessionState;
	chat(state: ChatState, action: never, log?: Log): ChatState;
	terminal(state: TerminalState, action: never, log?: Log): TerminalState;
}

function parse(version: string): [number, number, number] | undefined {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** The highest offered version whose major is 1; `undefined` when there is none. */
export function negotiateVersion(offered: readonly string[]): string | undefined {
	let best: { version: string; parts: [number, number, number] } | undefined;
	for (const version of offered) {
		const parts = parse(version);
		if (!parts || parts[0] !== 1) {
			continue;
		}
		if (!best || parts[1] > best.parts[1] || (parts[1] === best.parts[1] && parts[2] > best.parts[2])) {
			best = { version, parts };
		}
	}
	return best?.version;
}

let dispatchable: Promise<(action: StateAction) => boolean> | undefined;

/** Whether the protocol lets a client dispatch the action; the package is ESM-only, so it loads on demand. */
export function loadClientDispatchable(): Promise<(action: StateAction) => boolean> {
	dispatchable ??= import('@microsoft/agent-host-protocol').then(ahp => ahp.isClientDispatchable as unknown as (action: StateAction) => boolean);
	return dispatchable;
}

let reducers: Promise<Reducers> | undefined;

/** Loads the ESM-only package once; a dynamic import keeps it out of the CommonJS require path. */
export function loadReducers(): Promise<Reducers> {
	reducers ??= import('@microsoft/agent-host-protocol').then(ahp => ({
		root: ahp.rootReducer as Reducers['root'],
		session: ahp.sessionReducer as Reducers['session'],
		chat: ahp.chatReducer as Reducers['chat'],
		terminal: ahp.terminalReducer as Reducers['terminal']
	}));
	return reducers;
}
