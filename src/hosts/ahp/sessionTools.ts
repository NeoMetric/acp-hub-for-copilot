/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef } from '../../engine/model/chat';

/** What a chat's agent may ask of the hub's sessions: the nine tools of the Sessions group. */
export const SESSION_TOOL_NAMES = [
	'create_session', 'get_current_session', 'list_sessions', 'list_models',
	'send_message', 'get_session_context', 'rename_chat', 'archive_chat', 'delete_session',
] as const;

export const SESSION_STATUSES = ['idle', 'inProgress', 'inputNeeded', 'error', 'archived'] as const;
export const RELATIONSHIPS = ['currentSession', 'independent'] as const;
export const SEND_OPERATIONS = ['send', 'replace', 'cancel'] as const;
export const SEND_DELIVERIES = ['queue', 'steer'] as const;
export const CONTEXT_DETAILS = ['summary', 'digest', 'full'] as const;

/** The longest title a chat or session made by a tool may have. */
export const TITLE_LENGTH = 200;

const CHATS_SENTENCE = 'a session also lists `chats`: its main chat (`main: true`) and its other chats in order, each with a `title` and a `chat` URI that names that chat in `send_message`, `get_session_context`, `rename_chat` and `archive_chat`.';

const listSessions: ToolDef = {
	name: 'list_sessions',
	description: `List sessions and their compact metadata (status, working directories, timestamps). Each result includes \`session\`, the URI that names the session in other tools; ${CHATS_SENTENCE} Pass \`session\` to fetch a single known session by URI. By default archived sessions are omitted. Optionally filter by \`status\`, \`workspace\`, \`includeArchived\`, \`createdAfter\`, or \`createdBefore\`.`,
	inputSchema: {
		type: 'object',
		properties: {
			session: { type: 'string', description: 'Return only the session with this URI (a direct lookup that ignores the other filters). Use this to fetch one known session\'s metadata.' },
			status: {
				type: 'array',
				items: { type: 'string', enum: [...SESSION_STATUSES] },
				description: 'Only return sessions whose status matches one of these (e.g. `inputNeeded` for sessions awaiting a reply, `inProgress` for running ones, `archived` for sessions marked Done/completed — implies `includeArchived`). Omit to return every status.',
			},
			workspace: { type: 'string', description: 'Only return sessions working in this folder: an absolute path or a `file:` URI.' },
			includeArchived: { type: 'boolean', description: 'Whether to include archived sessions. Defaults to false; set true to also return archived sessions.' },
			createdAfter: { type: 'string', description: 'Only return sessions created at or after this time (ISO-8601 timestamp, e.g. `2025-01-31T00:00:00Z`).' },
			createdBefore: { type: 'string', description: 'Only return sessions created at or before this time (ISO-8601 timestamp).' },
		},
	},
	readOnly: true,
};

const getCurrentSession: ToolDef = {
	name: 'get_current_session',
	description: 'Get metadata for the session this conversation is running in, with its chats in `chats` like `list_sessions`. Use this to reference the current session or one of its chats (for example before adding a chat to it).',
	inputSchema: { type: 'object', properties: {} },
	readOnly: true,
};

const createSession: ToolDef = {
	name: 'create_session',
	description: 'Create delegated work and start it with an initial prompt, either in a new chat sharing the current session\'s workspace, or in an independent session.',
	inputSchema: {
		type: 'object',
		properties: {
			relationship: {
				type: 'string',
				enum: [...RELATIONSHIPS],
				description: 'Whether this work belongs to the current session or is independently managed. Use `currentSession` for tasks from the current plan or deliverable, including parallel or delegated tasks. Use `independent` for a separate deliverable that needs its own workspace or top-level lifecycle.',
			},
			prompt: { type: 'string', description: 'Initial prompt to send to the new session.' },
			workspace: { type: 'string', description: 'For `independent` work: an absolute folder path, a `file:` URI, or a working directory of an existing session. Omit to use the current session\'s workspace. Invalid for `currentSession`.' },
			title: { type: 'string', maxLength: TITLE_LENGTH, description: 'Short title for the new chat or independent session.' },
			model: { type: 'string', description: 'Optional model ID or display name. Defaults to the current chat\'s model. Call `list_models` to see the models.' },
		},
		required: ['relationship', 'prompt', 'title'],
	},
};

const listModels: ToolDef = {
	name: 'list_models',
	description: 'List the models you can pass as `create_session`\'s `model`, grouped by agent. Pass a listed id as `model`.',
	inputSchema: { type: 'object', properties: {} },
	readOnly: true,
};

const renameChat: ToolDef = {
	name: 'rename_chat',
	description: 'Rename one specific chat so it is easy to find later. Renaming the default chat also names its owning session, while the titles of other chats remain independent. Use a short, human-friendly chat name in sentence case (1-4 words). Pass a chat URI to target another chat, or omit `chat` to rename the chat in which this tool is running. Name a fresh chat once its scope is clear. Call this tool again whenever the user explicitly asks to rename the chat; every invocation replaces the current title.',
	inputSchema: {
		type: 'object',
		properties: {
			session: { type: 'string', description: 'Optional owning session: a session URI from `list_sessions`. When provided with `chat`, it must match that chat\'s session.' },
			chat: { type: 'string', description: 'The chat to rename: a chat or session URI. Omit when renaming the chat in which this tool is running.' },
			title: { type: 'string', maxLength: TITLE_LENGTH, description: 'Short, descriptive chat title, ideally 1-4 words.' },
		},
		required: ['title'],
	},
};

const archiveChat: ToolDef = {
	name: 'archive_chat',
	description: 'Archive a chat, or a whole session, so it no longer appears among active sessions. Use it when the user asks to archive a chat or session or to mark it done. Archiving a chat other than the main chat archives only that chat. Archiving a session\'s main chat (`main: true` in `chats`, or a session URI) archives the whole session with all of its chats. Archived chats keep their history and can be unarchived. To remove a session permanently, use `delete_session` instead. Refuses the chat this tool runs in and the main chat of its own session.',
	inputSchema: {
		type: 'object',
		properties: {
			chat: { type: 'string', description: 'The chat to archive: a chat URI from `list_sessions`, `get_current_session` or `create_session`. A session URI targets that session\'s main chat, which archives the whole session.' },
		},
		required: ['chat'],
	},
};

const sendMessage: ToolDef = {
	name: 'send_message',
	description: 'Send, replace, or cancel your message in an existing session or chat. Use `delivery: "queue"` (the default) for a separate turn; `delivery: "steer"` is not supported and is refused. Replace and cancel require the message ID and revision returned by an earlier call and succeed only while that queued message is pending. If it already started, the result reports `processing` or `completed`; send a queued follow-up instead. Delivery is asynchronous — this tool does not wait for or return a reply.',
	inputSchema: {
		type: 'object',
		properties: {
			operation: { type: 'string', enum: [...SEND_OPERATIONS], description: '`send` (default) creates a message, `replace` updates one of your pending queued messages, and `cancel` removes one of your pending queued messages.' },
			session: { type: 'string', description: 'The session or chat to message: a session URI from `list_sessions`, or a chat URI. A chat URI targets that specific chat; a session URI targets its main chat.' },
			message: { type: 'string', description: 'The complete message text. Required for `send` and `replace`; omit for `cancel`.' },
			delivery: { type: 'string', enum: [...SEND_DELIVERIES], description: 'For `send`: `queue` (default) makes a separate turn. `steer` is not supported.' },
			messageId: { type: 'string', description: 'For `replace` or `cancel`, the ID returned when this chat sent the message.' },
			expectedRevision: { type: 'number', description: 'For `replace` or `cancel`, the revision returned with a pending queued message. The operation fails if the message changed or started processing.' },
		},
		required: ['session'],
	},
};

const getSessionContext: ToolDef = {
	name: 'get_session_context',
	description: 'Read the recent conversation of an existing session or chat and your pending messages there. Use this to see what a session you created is doing, recover message IDs and revisions before replacing or cancelling pending work, or gather context before sending a message. Returns bounded excerpts at every detail level. For a shortened assistant reply, pass its responseTurnId and follow nextResponseOffset until truncated is false to read the complete reply. For session metadata (status, working directories, …) use `list_sessions` with the `session` argument.',
	inputSchema: {
		type: 'object',
		properties: {
			session: { type: 'string', description: 'The session or chat to read: a session URI from `list_sessions`, or a chat URI. A chat URI targets that specific chat; a session URI targets its main chat.' },
			detail: {
				type: 'string',
				enum: [...CONTEXT_DETAILS],
				description: 'How much conversation detail to return. `summary` (default): status and a short per-turn gist. `digest`: longer reply excerpts and tool-call names. `full`: longer excerpts and tool-call inputs. All levels are bounded; use responseTurnId to page through a shortened reply.',
			},
			transcriptLimit: { type: 'number', description: 'Maximum number of most-recent turns to include. Defaults to 10; capped at 50.' },
			responseTurnId: { type: 'string', description: 'Read one completed turn\'s complete assistant reply in pages of up to 8000 characters instead of a transcript. Use the exact responseTurnId returned for a shortened reply. Follow nextResponseOffset until truncated is false before treating the reply as fully read.' },
			responseOffset: { type: 'integer', minimum: 0, description: 'Character offset for responseTurnId, initially 0. Continue with the returned nextResponseOffset. Requires responseTurnId.' },
		},
		required: ['session'],
	},
	readOnly: true,
};

const deleteSession: ToolDef = {
	name: 'delete_session',
	description: 'Permanently delete a session (identified by a session URI from `list_sessions`), including its stored data. This cannot be undone. Refuses to delete the current session.',
	inputSchema: {
		type: 'object',
		properties: {
			session: { type: 'string', description: 'The session to delete: a session URI from `list_sessions` or `create_session`.' },
		},
		required: ['session'],
	},
};

/** The nine tool definitions, in the order of {@link SESSION_TOOL_NAMES}. */
export const SESSION_TOOLS: readonly ToolDef[] = [
	createSession, getCurrentSession, listSessions, listModels, sendMessage, getSessionContext, renameChat, archiveChat, deleteSession,
];
