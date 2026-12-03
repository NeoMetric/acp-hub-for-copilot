/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The shapes the HTTP server and its clients agree on. Both the extension and
 * the server bundle this file, so it holds types and constants alone: no Node
 * or VS Code import may appear here.
 */

/** The name a client checks before it trusts a `/health` answer. */
export const SERVER_NAME = 'acp-hub';

/**
 * The version of this contract. A server that does not name a version is older
 * than this one and cannot be talked to.
 */
export const API_VERSION = 8;

/** `POST /shutdown`: asks a server that was given a way to stop to close, agents and all. */
export const SHUTDOWN_ROUTE = '/shutdown';

/** `POST /v1/warm`: starts every enabled agent's process ahead of its first chat. */
export const WARM_ROUTE = '/v1/warm';

/** `POST /v1/models/refresh`: reads every usable agent's models again; answers the agent ids that gave a list. */
export const MODELS_REFRESH_ROUTE = '/v1/models/refresh';

/** What `POST /v1/models/refresh` answers. */
export interface ModelsRefreshWire {
	refreshed: string[];
}

/** `GET /health`: who the server is, and what it can drive right now. */
export interface HealthWire {
	status: 'ok';
	name: typeof SERVER_NAME;
	version: string;
	apiVersion: number;
	openSessions: number;
	agents: Array<{ id: string; installed: boolean; openSessions: number }>;
	/** Whether the server serves the Agent Runs API. */
	runs: boolean;
}

/** One reasoning effort a model offers, as the picker shows it. */
export interface EffortWire {
	value: string;
	label: string;
	description: string;
}

/** Everything the picker needs about one model, beside its wire id. */
export interface ModelInfoWire {
	name: string;
	family: string;
	version: string;
	detail?: string;
	tooltip?: string;
	maxInputTokens: number;
	maxOutputTokens: number;
	toolCalling: boolean;
	imageInput: boolean;
	efforts: EffortWire[];
	defaultEffort?: string;
	effortTitle?: string;
	effortDescription?: string;
	/** The key of the account the model belongs to; it stays the same when the account is renamed. */
	account?: string;
	/** The name the user gave that account; blank for the account that has none. */
	accountName?: string;
}

/** One entry of `GET /v1/models`, as a stock OpenAI client reads it. */
export interface ModelWire {
	id: string;
	object: 'model';
	/** When the server first published the model, in unix seconds; one stable value per process. */
	created: number;
	owned_by: string;
	acp?: ModelInfoWire;
}

/** One labelled piece of the system prompt a client sends. */
export interface AcpPromptSection {
	id: string;
	/** Names the section when it is retracted; a section without a label is retracted line by line. */
	label?: string;
	text: string;
	/** `fixed` is written once and never compared; `chat` names one chat and stays out of the session prompt. */
	kind?: 'fixed' | 'chat';
}

/** The request context the extension sends in the `acp` field of a chat body. */
export interface AcpRequestExtras {
	/**
	 * The id the engine keys this chat's agent session on. It rests on the chat's
	 * whole opening, so a chat and each of its sub-agents — which share a
	 * conversation but open differently — get sessions of their own.
	 */
	sessionKey?: string;
	/** The id of the chat for per-chat figures; the sub-agents of one chat share it. */
	chatId?: string;
	label?: string;
	cwd?: string;
	workspaceFolders?: string[];
	/** The system prompt as sections, in the order they are written. */
	systemPrompt?: { sections: AcpPromptSection[] };
	/** The older single-section form of `systemPrompt`: read as one section named `guidance`. */
	systemGuidance?: string;
	chatContext?: string;
	/**
	 * The names of the offered tools that change nothing, which an agent may run
	 * alongside each other. A tool not named here is run on its own.
	 */
	readOnlyTools?: string[];
	/** The key of the account the chat is for; with it the model's prefix is ignored, and a key no account has is refused. */
	account?: string;
	/**
	 * The user's own instructions for the chat, as the client wants the agent to read them.
	 * The session is sent them once, and again whenever their text changes.
	 */
	instructions?: string;
	/**
	 * How many messages at the end of the request the client will not send again. They are
	 * forwarded with this request, but the session does not count them as part of the chat.
	 */
	transientTail?: number;
}

/** `POST /v1/runs`: opens a run, an agent session a client drives turn by turn. */
export const RUNS_ROUTE = '/v1/runs';

/** `GET /v1/runs/options`: the tool presets, and which of them each agent offers. */
export const RUN_OPTIONS_ROUTE = '/v1/runs/options';

/** What kind of work a tool does; a client labels each tool it offers with one. */
export type ToolCategoryWire = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'subagent' | 'other';

/** A tool the client runs itself and offers to a run's agent. */
export interface RunClientToolWire {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	category: ToolCategoryWire;
	/** The tool's result is not known until the client has run it, so the agent waits on the client. */
	liveExecute?: boolean;
}

/** One piece of a prompt, or of a stored prompt. */
export type RunContentBlockWire =
	| { type: 'text'; text: string }
	| { type: 'image'; data: string; mimeType: string }
	| { type: 'resource_link'; uri: string; name: string }
	| { type: 'resource'; resource: { uri: string; text: string; mimeType?: string } };

/** The body of `POST /v1/runs`. */
export interface RunCreateWire {
	model: string;
	account?: string;
	cwd: string;
	preset: string;
	clientTools: RunClientToolWire[];
	/** The system prompt as sections; the agent's session is opened with them. */
	instructions?: AcpPromptSection[];
}

/** What `POST /v1/runs` answers. */
export interface RunCreatedWire {
	runId: string;
	agent: string;
	model: string;
	preset: string;
}

/** The `error.code` of a refusal because the run is closed; the client continues in a new run. */
export const RUN_CLOSED_CODE = 'run_closed';

/** The body of `POST /v1/runs/{id}/prompt`. */
export interface RunPromptWire {
	prompt: RunContentBlockWire[];
	model?: string;
	reasoningEffort?: string;
	instructions?: AcpPromptSection[];
	/** The client's own id for this turn; the run log keeps it with the prompt. */
	requestId?: string;
}

/** One answer a permission request offers. */
export interface RunPermissionOptionWire {
	optionId: string;
	name: string;
	kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

/** What the agent waits on the client for during a turn; the client answers it on `/replies`. */
export type RunRequestWire =
	| { kind: 'permission'; id: string; title: string; permissionKind: 'edit' | 'execute' | 'fetch' | 'other'; detail?: string; toolCallId?: string; options: RunPermissionOptionWire[] }
	| { kind: 'client_tool_call'; id: string; name: string; input: unknown; toolCallId?: string };

/**
 * A file an agent's tool call changed, with what it held before and after. A text is the file's
 * UTF-8 content, and `null` says the file does not exist.
 */
export interface RunEditWire {
	toolCallId: string;
	/** The file's absolute path. */
	path: string;
	before: string | null;
	after: string | null;
}

/**
 * One event of a turn's stream. `update` carries an ACP session update as the agent sent it;
 * `clientTool` is set when the tool call is the agent calling one of the client's tools, by the
 * name the client listed it under. `toolName` is the name the agent gives the tool of a tool call.
 * An `edit` precedes the update that completes its tool call.
 * `hubTool` is set when the tool call is the agent calling one of the hub's own tools, by that
 * tool's name. `parentToolCallId` names the tool call of a subagent the update belongs to, and `subagent` is set
 * when the tool call starts one. A `child` carries an event of a subagent's own run, which the
 * client answers on that run (`agentId`); `toolCallId` is the parent's tool call that started it.
 */
export type RunEventWire =
	| { type: 'update'; update: Record<string, unknown>; toolName?: string; clientTool?: string; hubTool?: string; parentToolCallId?: string; subagent?: { name?: string; model?: string; reasoningEffort?: string; task?: string } }
	| { type: 'child'; agentId: string; toolCallId?: string; event: RunEventWire }
	| { type: 'edit'; edit: RunEditWire }
	| { type: 'request'; request: RunRequestWire }
	| { type: 'notice'; text: string }
	| { type: 'end'; stopReason: string }
	| { type: 'error'; message: string };

/** The body of `POST /v1/runs/{id}/replies`. */
export type RunReplyWire =
	| { id: string; permission: { optionId: string } | { cancelled: true } }
	| { id: string; toolResult: { content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError?: boolean } };

/** A tool preset, by the id a run is created with. */
export interface RunPresetWire {
	id: string;
	name: string;
}

/** What `GET /v1/runs/options` answers. */
export interface RunOptionsWire {
	presets: RunPresetWire[];
	agents: Array<{ key: string; displayName: string; presets: string[] }>;
}

/** One stored line of a run: a prompt, or an event, with the time and the turn it belongs to. */
export type RunLogEntryWire = { at: number; turn: number } & ({ type: 'prompt'; prompt: RunContentBlockWire[]; requestId?: string } | RunEventWire);

/** What `GET /v1/runs/{id}` answers: the run's header and everything stored of it. */
export interface RunLogWire {
	runId: string;
	agent: string;
	model: string;
	preset: string;
	entries: RunLogEntryWire[];
}

/** `PUT /v1/client/folders`: a client reports the folders it has open. */
export const CLIENT_FOLDERS_ROUTE = '/v1/client/folders';

/** The body of `PUT /v1/client/folders`; no folders makes the server forget the client. */
export interface ClientFoldersWire {
	clientId: string;
	folders: string[];
	/** What the client calls its approval and mode pickers; sessions keep these names. */
	pickers?: {
		approval: { key: string; manual: string; allowAll: string };
		mode: { key: string; interactive: string; autopilot: string };
	};
}

/** The WebSocket path of the Agent Host Protocol endpoint. */
export const AHP_ROUTE = '/ahp';
