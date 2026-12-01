/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ClientFoldersWire, ModelWire } from '../http/wire';
import { CLIENT_FOLDERS_ROUTE, MODELS_REFRESH_ROUTE } from '../http/wire';
import type { ServerEndpoint } from './serverLink';

/**
 * The window's HTTP client for the server's chat surface. It holds no engine
 * and no editor API: it lists the models the server publishes and reads the
 * stream of one turn, so the provider above it only has to turn events into
 * what Copilot renders.
 */

const MODELS_ROUTE = '/v1/models';
const CHAT_ROUTE = '/v1/chat/completions';

/** One thing a turn said, as the provider above reports it. */
export type WireEvent =
	| { type: 'text'; text: string }
	| { type: 'thought'; text: string }
	| { type: 'tool-call'; callId: string; name: string; input: unknown }
	| { type: 'usage'; usage: WireUsage };

/** The figures of a turn, in the shape the chat already reports them in. */
export interface WireUsage {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
	prompt_tokens_details?: { cached_tokens?: number };
	completion_tokens_details?: { reasoning_tokens?: number };
}

/** A turn the server could not be talked through, in words the chat can show. */
export class ServerChatError extends Error {
	/** The HTTP status and the server's error code, when the server refused the request. */
	constructor(message: string, readonly status?: number, readonly code?: string) {
		super(message);
		this.name = 'ServerChatError';
	}
}

/** The models the server publishes, with whatever picker metadata it added. */
export async function listModels(endpoint: ServerEndpoint, signal?: AbortSignal): Promise<ModelWire[]> {
	const response = await sendToServer(endpoint, MODELS_ROUTE, { method: 'GET', signal }, 'the model list');
	let value: unknown;
	try {
		value = JSON.parse(await response.text());
	} catch {
		throw new ServerChatError(`The server at ${endpoint.baseUrl} answered the model list with something that is not JSON.`);
	}
	return modelsOf(value);
}

/** Asks the server to read the agents' models again, and answers the agent ids that gave a list. */
export async function refreshModels(endpoint: ServerEndpoint, signal?: AbortSignal): Promise<string[]> {
	const response = await sendToServer(endpoint, MODELS_REFRESH_ROUTE, { method: 'POST', signal }, 'the model refresh');
	const value = parseJson(await response.text()) as { refreshed?: unknown } | undefined;
	return Array.isArray(value?.refreshed) ? value.refreshed.filter((id): id is string => typeof id === 'string') : [];
}

/** Tells the server which folders this window has open; an empty list makes it forget the window. */
export async function putClientFolders(endpoint: ServerEndpoint, body: ClientFoldersWire, signal?: AbortSignal): Promise<void> {
	await sendToServer(endpoint, CLIENT_FOLDERS_ROUTE, {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
		signal,
	}, 'the folder report');
}

/**
 * Sends one chat request and reports what the reply streams. Tool calls are
 * assembled from their deltas by index, since their arguments arrive in pieces.
 * A reply ends at `[DONE]`; one that stops before it was cut, and one whose only
 * word is an `error` chunk is that error, thrown with the server's own words. A
 * signal that fires ends the read without an error: the window left the turn.
 */
export async function streamChat(endpoint: ServerEndpoint, body: unknown, signal: AbortSignal, onEvent: (event: WireEvent) => void): Promise<void> {
	let response: Response;
	try {
		response = await sendToServer(endpoint, CHAT_ROUTE, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body ?? {}),
			signal,
		}, 'the chat request');
	} catch (error) {
		if (signal.aborted) {
			return;
		}
		throw error;
	}

	const stream = response.body;
	if (!stream) {
		throw unreadable(endpoint, undefined);
	}

	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const pending = new Map<number, { id: string; name: string; arguments: string }>();
	let buffer = '';
	let done = false;

	/** Reports the calls whose deltas are all in, in the order the model made them. */
	const reportCalls = (): void => {
		for (const index of [...pending.keys()].sort((left, right) => left - right)) {
			const call = pending.get(index);
			pending.delete(index);
			if (call) {
				onEvent({ type: 'tool-call', callId: call.id, name: call.name, input: argumentsOf(call.arguments) });
			}
		}
	};

	/** Reads one `data:` payload; `true` when it ended the stream. */
	const read = (payload: string): boolean => {
		if (payload === '[DONE]') {
			return true;
		}
		const value = parseJson(payload);
		if (!isObject(value)) {
			return false;
		}
		// A turn the server could not finish is one error chunk, no finish and then `[DONE]`: the error is the answer.
		if (isObject(value.error)) {
			throw new ServerChatError(textOf(value.error.message) ?? 'The server ended the turn with an error and no words.');
		}
		const choice = Array.isArray(value.choices) ? value.choices[0] : undefined;
		if (isObject(choice)) {
			const delta = isObject(choice.delta) ? choice.delta : {};
			if (typeof delta.content === 'string' && delta.content.length > 0) {
				onEvent({ type: 'text', text: delta.content });
			}
			// OpenRouter names its thinking `reasoning`; it counts when `reasoning_content` is absent, null or empty.
			const thinking = typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0 ? delta.reasoning_content : delta.reasoning;
			if (typeof thinking === 'string' && thinking.length > 0) {
				onEvent({ type: 'thought', text: thinking });
			}
			if (Array.isArray(delta.tool_calls)) {
				mergeCalls(pending, delta.tool_calls);
			}
			if (typeof choice.finish_reason === 'string') {
				reportCalls();
			}
		}
		// The figures of a turn travel alone, in the final chunk whose choice list is empty.
		const usage = usageOf(value.usage);
		if (usage) {
			onEvent({ type: 'usage', usage });
		}
		return false;
	};

	try {
		reading: for (;;) {
			const { value, done: ended } = await reader.read();
			if (ended) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const at = buffer.indexOf('\n');
				if (at < 0) {
					break;
				}
				const line = buffer.slice(0, at).replace(/\r$/, '');
				buffer = buffer.slice(at + 1);
				if (!line.startsWith('data:')) {
					continue;
				}
				const payload = line.slice('data:'.length).trim();
				if (payload.length === 0) {
					continue;
				}
				if (read(payload)) {
					done = true;
					break reading;
				}
			}
		}
	} catch (error) {
		if (signal.aborted) {
			return;
		}
		// The server's own words for a failed turn, and not a claim that the reply was cut.
		throw error instanceof ServerChatError ? error : unreadable(endpoint, error);
	} finally {
		await release(reader);
	}

	if (!done) {
		throw unreadable(endpoint, undefined);
	}
}

function modelsOf(value: unknown): ModelWire[] {
	if (!isObject(value) || !Array.isArray(value.data)) {
		return [];
	}
	const models: ModelWire[] = [];
	for (const entry of value.data) {
		if (isObject(entry) && typeof entry.id === 'string' && entry.id.length > 0) {
			models.push(entry as unknown as ModelWire);
		}
	}
	return models;
}

/** One request to the server, answered or refused in words the chat can show. */
export async function sendToServer(endpoint: ServerEndpoint, route: string, init: RequestInit, what: string): Promise<Response> {
	const headers: Record<string, string> = { accept: 'application/json, text/event-stream', ...(init.headers as Record<string, string> | undefined) };
	if (endpoint.token !== undefined) {
		headers.authorization = `Bearer ${endpoint.token}`;
	}
	let response: Response;
	try {
		response = await fetch(`${endpoint.baseUrl}${route}`, { ...init, headers });
	} catch (error) {
		throw new ServerChatError(`Could not reach the server at ${endpoint.baseUrl}: ${messageOf(error)}`);
	}
	if (!response.ok) {
		throw await refusalOf(endpoint, response, what);
	}
	return response;
}

/** What a server that said no answered, in one readable sentence. */
async function refusalOf(endpoint: ServerEndpoint, response: Response, what: string): Promise<ServerChatError> {
	const { detail, code } = await detailOf(response);
	const answer = `${what}: HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${detail ? ` — ${detail}` : ''}`;
	// Never the token itself: it is the one thing that must not reach a log or a chat.
	const hint = response.status !== 401 && response.status !== 403 ? ''
		: endpoint.token === undefined
			? ' The request carried no bearer token, so the server refused it.'
			: ' The bearer token was refused; the token file the server was started with may be stale, so restart the server.';
	return new ServerChatError(`The server at ${endpoint.baseUrl} refused ${answer}.${hint}`, response.status, code);
}

/** The server's own words for a refusal, from its error body when it wrote one. */
async function detailOf(response: Response): Promise<{ detail: string; code?: string }> {
	let text: string;
	try {
		text = await response.text();
	} catch {
		return { detail: '' };
	}
	const value = parseJson(text);
	const error = isObject(value) && isObject(value.error) ? value.error : undefined;
	return { detail: (textOf(error?.message) ?? text).trim().slice(0, 300), code: textOf(error?.code) };
}

function unreadable(endpoint: ServerEndpoint, error: unknown): ServerChatError {
	const reason = error === undefined ? '' : ` (${messageOf(error)})`;
	return new ServerChatError(`The server at ${endpoint.baseUrl} ended the reply before it finished${reason}.`);
}

async function release(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	try {
		await reader.cancel();
	} catch {
		// The reply is already gone; there is nothing left to release.
	}
}

/** Keeps the pieces of each call under the index the deltas name. */
function mergeCalls(pending: Map<number, { id: string; name: string; arguments: string }>, deltas: readonly unknown[]): void {
	deltas.forEach((value, position) => {
		if (!isObject(value)) {
			return;
		}
		const index = typeof value.index === 'number' ? value.index : position;
		const call = pending.get(index) ?? { id: '', name: '', arguments: '' };
		const fn = isObject(value.function) ? value.function : {};
		if (typeof value.id === 'string' && value.id.length > 0) {
			call.id = value.id;
		}
		if (typeof fn.name === 'string' && fn.name.length > 0) {
			call.name = fn.name;
		}
		if (typeof fn.arguments === 'string') {
			call.arguments += fn.arguments;
		}
		pending.set(index, call);
	});
}

/** The arguments of a call, which an agent may have written as text that is not JSON. */
function argumentsOf(value: string): unknown {
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return {};
	}
	const parsed = parseJson(trimmed);
	return parsed === undefined ? value : parsed;
}

/** The figures of a turn: the server always sends its counts, and caches only when some of the prompt was cached. */
function usageOf(value: unknown): WireUsage | undefined {
	return isObject(value) && typeof value.prompt_tokens === 'number' && typeof value.completion_tokens === 'number'
		? value as unknown as WireUsage
		: undefined;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

function textOf(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
