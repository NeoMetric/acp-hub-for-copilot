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
export const API_VERSION = 5;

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
