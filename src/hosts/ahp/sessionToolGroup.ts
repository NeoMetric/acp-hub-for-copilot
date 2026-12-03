/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { HubToolCall, HubToolGroup } from '../../engine/agentRuns/hubToolGroups';
import type { RunService } from '../../engine/agentRuns/RunService';
import type { ToolResult } from '../../engine/model/chat';
import type { ChannelStore } from './channels';
import type { ChatState, Message, SessionState } from './protocol';
import { RELATIONSHIPS, SESSION_STATUSES, SESSION_TOOLS, SESSION_TOOL_NAMES, TITLE_LENGTH } from './sessionTools';
import type { SessionRecord, Sessions } from './sessions';
import type { TurnFlow } from './turnFlow';

/** A chat made by `create_session` from a chat made that way is one level deeper; at this depth the tool refuses. */
const MAX_SPAWN_DEPTH = 3;
/** How many chats and sessions one session may make in all. */
const MAX_MADE_PER_SESSION = 50;

const NOT_IMPLEMENTED = ' is not implemented yet.';

export interface SessionToolDeps {
	readonly sessions: Sessions;
	readonly turns: TurnFlow;
	readonly channels: ChannelStore;
	readonly runs: RunService;
}

const errorResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
const jsonResult = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

const argsOf = (input: unknown): Record<string, unknown> => typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
const textOf = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** The path a workspace names: an absolute path or a `file:` URI; `undefined` when it is neither. */
function folderPathOf(workspace: string): string | undefined {
	if (/^file:/i.test(workspace)) {
		try {
			return fileURLToPath(workspace);
		} catch {
			return undefined;
		}
	}
	return path.isAbsolute(workspace) ? workspace : undefined;
}

const sameFolder = (a: string, b: string): boolean => {
	const [left, right] = [path.resolve(a), path.resolve(b)];
	return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

/** The hub's session tools: they start, list and inspect sessions and chats from inside a chat's run. */
export function sessionToolGroup(deps: SessionToolDeps): HubToolGroup {
	const { sessions, turns, channels, runs } = deps;
	/** How many levels of `create_session` a chat stands under; a chat nobody made that way is not in it. */
	const depthOf = new Map<string, number>();
	/** How many chats and sessions each session has made. */
	const madeIn = new Map<string, number>();

	/** The model id a tool call asks for, or the caller's own when it asks for none; `undefined` when no such model exists. */
	function modelOf(requested: unknown, own: string): string | undefined {
		if (requested === undefined || requested === '' || requested === own) {
			return own;
		}
		if (typeof requested !== 'string') {
			return undefined;
		}
		const models = runs.models();
		const byId = models.find(model => model.id === requested);
		const byName = models.filter(model => model.name.toLowerCase() === requested.toLowerCase());
		return byId?.id ?? (byName.length === 1 ? byName[0].id : undefined);
	}

	/** The caller's effective approval and mode, written under the names the caller's session uses. */
	function pickerValuesOf(chat: string, session: string): { pickers: NonNullable<ReturnType<Sessions['pickersOf']>>; values: Record<string, unknown> } | undefined {
		const pickers = sessions.pickersOf(session);
		if (!pickers) {
			return undefined;
		}
		const chatValues = channels.state<ChatState>(chat)?.config?.values ?? {};
		const sessionValues = channels.state<SessionState>(session)?.config?.values ?? {};
		const values: Record<string, unknown> = {};
		for (const key of [pickers.approval.key, pickers.mode.key]) {
			const value = key in chatValues ? chatValues[key] : sessionValues[key];
			if (value !== undefined) {
				values[key] = value;
			}
		}
		return { pickers, values };
	}

	function createSession(input: unknown, call: HubToolCall): ToolResult {
		const args = argsOf(input);
		const caller = turns.chatOfRun(call.runId);
		const session = caller === undefined ? undefined : sessions.sessionOf(caller);
		if (caller === undefined || session === undefined) {
			return errorResult('No chat is answering this run.');
		}
		const relationship = (RELATIONSHIPS as readonly unknown[]).includes(args.relationship) ? args.relationship as typeof RELATIONSHIPS[number] : undefined;
		const prompt = textOf(args.prompt);
		const title = textOf(args.title)?.trim().slice(0, TITLE_LENGTH);
		if (relationship === undefined || prompt === undefined || title === undefined) {
			return errorResult('create_session needs a relationship (`currentSession` or `independent`), a prompt and a title.');
		}
		if (args.workspace !== undefined && relationship !== 'independent') {
			return errorResult('`workspace` applies only to an `independent` session; a chat in the current session shares its workspace.');
		}
		const model = modelOf(args.model, call.model);
		if (model === undefined) {
			return errorResult(`No model "${String(args.model)}"; call list_models to see the models.`);
		}
		const depth = depthOf.get(caller) ?? 0;
		if (depth >= MAX_SPAWN_DEPTH) {
			return errorResult(`Work made by create_session may nest at most ${MAX_SPAWN_DEPTH} levels deep.`);
		}
		if ((madeIn.get(session) ?? 0) >= MAX_MADE_PER_SESSION) {
			return errorResult(`A session may make at most ${MAX_MADE_PER_SESSION} chats and sessions with create_session.`);
		}
		const picked = pickerValuesOf(caller, session);
		if (!picked) {
			return errorResult('The current session is not known.');
		}
		const message = { text: prompt, origin: { kind: 'agent' }, model: { id: model } } as unknown as Message;

		if (relationship === 'currentSession') {
			const chat = `ahp-chat:/${randomUUID()}`;
			sessions.addPeerChat(session, { resource: chat, title, config: picked.values });
			madeIn.set(session, (madeIn.get(session) ?? 0) + 1);
			depthOf.set(chat, depth + 1);
			if (turns.startTurn(chat, message) === undefined) {
				return errorResult(`The chat ${chat} was made but its first turn could not start.`);
			}
			return jsonResult({ session, chat });
		}

		const folder = workspaceOf(args.workspace, session);
		if ('error' in folder) {
			return errorResult(folder.error);
		}
		const made = sessions.openSession({ folder: folder.url, pickers: picked.pickers, configValues: picked.values });
		madeIn.set(session, (madeIn.get(session) ?? 0) + 1);
		depthOf.set(made.chat, depth + 1);
		turns.inheritPlugins(made.session, session);
		if (turns.startTurn(made.chat, message) === undefined) {
			return errorResult(`The session ${made.session} was made but its first turn could not start.`);
		}
		// The first turn names the session after its message; the title the agent chose wins.
		turns.titleChat(made.chat, title);
		return jsonResult(made);
	}

	/** The folder an independent session works in, as a `file:` URL: the one named, else the caller session's. */
	function workspaceOf(workspace: unknown, session: string): { url: string } | { error: string } {
		if (workspace === undefined || workspace === '') {
			const own = channels.state<SessionState>(session)?.workingDirectories?.[0];
			return own === undefined ? { error: 'The current session has no workspace; name one in `workspace`.' } : { url: own };
		}
		const folder = typeof workspace === 'string' ? folderPathOf(workspace) : undefined;
		if (folder === undefined) {
			return { error: '`workspace` must be an absolute folder path or a `file:` URI.' };
		}
		try {
			if (!fs.statSync(folder).isDirectory()) {
				return { error: `${folder} is not a folder.` };
			}
		} catch {
			return { error: `The folder ${folder} does not exist.` };
		}
		return { url: pathToFileURL(folder).href };
	}

	function recordOf(session: string | undefined): SessionRecord | undefined {
		return session === undefined ? undefined : sessions.records().find(record => record.session === session);
	}

	function listSessions(input: unknown): ToolResult {
		const args = argsOf(input);
		const records = sessions.records();
		if (args.session !== undefined) {
			return jsonResult({ sessions: records.filter(record => record.session === args.session) });
		}
		const statuses = Array.isArray(args.status) ? args.status.filter((status): status is string => (SESSION_STATUSES as readonly unknown[]).includes(status)) : [];
		const includeArchived = args.includeArchived === true || statuses.includes('archived');
		const after = typeof args.createdAfter === 'string' ? Date.parse(args.createdAfter) : undefined;
		const before = typeof args.createdBefore === 'string' ? Date.parse(args.createdBefore) : undefined;
		if (Number.isNaN(after) || Number.isNaN(before)) {
			return errorResult('`createdAfter` and `createdBefore` must be ISO-8601 timestamps.');
		}
		const workspace = typeof args.workspace === 'string' ? folderPathOf(args.workspace) : undefined;
		if (args.workspace !== undefined && workspace === undefined) {
			return errorResult('`workspace` must be an absolute folder path or a `file:` URI.');
		}
		const listed = records.filter(record => {
			const created = Date.parse(record.createdAt);
			return (includeArchived || !record.archived)
				&& (statuses.length === 0 || statuses.includes(record.status) || (record.archived && statuses.includes('archived')))
				&& (workspace === undefined || record.workingDirectories.some(url => { const own = folderPathOf(url); return own !== undefined && sameFolder(own, workspace); }))
				&& (after === undefined || created >= after)
				&& (before === undefined || created <= before);
		});
		return jsonResult({ sessions: listed });
	}

	function listModels(): ToolResult {
		const agents = new Map<string, Array<Record<string, unknown>>>();
		for (const model of runs.models()) {
			const entry = { id: model.id, name: model.name, ...(model.efforts?.length ? { reasoningEfforts: model.efforts.map(effort => effort.value), ...(model.defaultEffort === undefined ? {} : { defaultReasoningEffort: model.defaultEffort }) } : {}) };
			agents.set(model.agent, [...(agents.get(model.agent) ?? []), entry]);
		}
		return jsonResult({ agents: [...agents].map(([agent, models]) => ({ agent, models })) });
	}

	return {
		id: 'sessions',
		label: 'Sessions',
		required: false,
		names: SESSION_TOOL_NAMES,
		confirms: ['delete_session'],
		toolsFor: offer => offer.depth === 0 ? SESSION_TOOLS : [],
		call: (name, input, call) => {
			switch (name) {
				case 'create_session':
					return Promise.resolve(createSession(input, call));
				case 'get_current_session': {
					const caller = turns.chatOfRun(call.runId);
					const record = recordOf(caller === undefined ? undefined : sessions.sessionOf(caller));
					return Promise.resolve(record ? jsonResult(record) : errorResult('No chat is answering this run.'));
				}
				case 'list_sessions':
					return Promise.resolve(listSessions(input));
				case 'list_models':
					return Promise.resolve(listModels());
				default:
					return Promise.resolve(errorResult(`${name}${NOT_IMPLEMENTED}`));
			}
		},
	};
}
