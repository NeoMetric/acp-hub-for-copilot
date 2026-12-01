/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'node:http';
import { AdapterNotInstalledError } from '../../engine/acp/agentClient';
import { RunError, type RunService } from '../../engine/agentRuns/RunService';
import { readJsonBody } from './server';
import { RUN_OPTIONS_ROUTE, RUNS_ROUTE, type AcpPromptSection, type RunClientToolWire, type RunContentBlockWire, type RunCreateWire, type RunEventWire, type RunPromptWire, type RunReplyWire, type ToolCategoryWire } from './wire';

const CATEGORIES: readonly ToolCategoryWire[] = ['read', 'edit', 'execute', 'search', 'fetch', 'subagent', 'other'];

/**
 * Serves the Agent Runs routes. Returns false when the route is not one of them, so the caller
 * goes on to its other routes.
 */
export async function handleRuns(runs: RunService, route: string, method: string, request: http.IncomingMessage, response: http.ServerResponse, keepAliveMs: number): Promise<boolean> {
	if (route !== RUNS_ROUTE && !route.startsWith(`${RUNS_ROUTE}/`)) {
		return false;
	}
	try {
		await serve(runs, route, method, request, response, keepAliveMs);
	} catch (error) {
		if (error instanceof RunError) {
			sendError(response, error.status, error.message, error.code);
		} else if (error instanceof AdapterNotInstalledError) {
			sendError(response, 404, error.message);
		} else {
			sendError(response, 500, error instanceof Error ? error.message : String(error));
		}
	}
	return true;
}

async function serve(runs: RunService, route: string, method: string, request: http.IncomingMessage, response: http.ServerResponse, keepAliveMs: number): Promise<void> {
	if (route === RUNS_ROUTE) {
		if (method !== 'POST') {
			return methodNotAllowed(response, ['POST']);
		}
		return sendJson(response, 201, await runs.create(createInputOf(await body(request))));
	}
	if (route === RUN_OPTIONS_ROUTE) {
		if (method !== 'GET') {
			return methodNotAllowed(response, ['GET']);
		}
		return sendJson(response, 200, runs.options());
	}
	const [runId, verb, ...extra] = route.slice(RUNS_ROUTE.length + 1).split('/');
	if (extra.length > 0 || (verb !== undefined && verb !== 'prompt' && verb !== 'replies' && verb !== 'cancel')) {
		return sendError(response, 404, `No route for ${method} ${route}.`);
	}
	if (verb === undefined) {
		if (method === 'DELETE') {
			if (!await runs.close(runId)) {
				return sendError(response, 404, 'Unknown run.');
			}
			response.writeHead(204);
			response.end();
			return;
		}
		if (method !== 'GET') {
			return methodNotAllowed(response, ['GET', 'DELETE']);
		}
		const log = runs.read(runId);
		return log ? sendJson(response, 200, log) : sendError(response, 404, 'Unknown run.');
	}
	if (method !== 'POST') {
		return methodNotAllowed(response, ['POST']);
	}
	if (verb === 'cancel') {
		return runs.cancel(runId) ? sendJson(response, 202, { status: 'cancelling' }) : sendError(response, 404, 'Unknown run.');
	}
	if (verb === 'replies') {
		if (!runs.reply(runId, replyOf(await body(request)))) {
			return sendError(response, 404, 'No request with that id is waiting in this run.');
		}
		response.writeHead(204);
		response.end();
		return;
	}
	await streamTurn(runs, runId, promptOf(await body(request)), response, keepAliveMs);
}

/** SSE: one `data:` line per event of the turn; the stream closes with the turn's `end` or `error`. */
async function streamTurn(runs: RunService, runId: string, input: RunPromptWire, response: http.ServerResponse, keepAliveMs: number): Promise<void> {
	const controller = new AbortController();
	const write = (event: RunEventWire): void => {
		if (!response.writableEnded && !response.destroyed) {
			response.write(`data: ${JSON.stringify(event)}\n\n`);
		}
	};
	// A run that cannot take the turn is refused before any stream starts.
	const run = runs.begin(runId, input, write, controller.signal);
	response.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache',
		'Connection': 'keep-alive',
	});
	const keepAlive = setInterval(() => {
		if (!response.writableEnded && !response.destroyed) {
			response.write(': keep-alive\n\n');
		}
	}, keepAliveMs);
	keepAlive.unref();
	const disconnected = (): void => controller.abort();
	response.on('close', disconnected);
	try {
		await run();
	} finally {
		clearInterval(keepAlive);
		response.off('close', disconnected);
		if (!response.writableEnded && !response.destroyed) {
			response.end();
		}
	}
}

/** The JSON body of a request; one that cannot be read is a 400. */
async function body(request: http.IncomingMessage): Promise<Record<string, unknown>> {
	try {
		return (await readJsonBody(request)).body;
	} catch (error) {
		throw invalid(error instanceof Error ? error.message : String(error));
	}
}

/** What the client sent that no run can take. */
function invalid(message: string): RunError {
	return new RunError(message, 400);
}

function createInputOf(value: Record<string, unknown>): RunCreateWire {
	const { model, account, cwd, preset, clientTools, instructions } = value;
	if (typeof model !== 'string' || model.trim() === '') {
		throw invalid('The body needs a "model".');
	}
	if (account !== undefined && typeof account !== 'string') {
		throw invalid('"account" is a string.');
	}
	if (typeof cwd !== 'string' || cwd === '') {
		throw invalid('The body needs a "cwd".');
	}
	if (typeof preset !== 'string' || preset === '') {
		throw invalid('The body needs a "preset".');
	}
	return { model: model.trim(), account: account === '' ? undefined : account, cwd, preset, clientTools: clientToolsOf(clientTools), instructions: sectionsOf(instructions) };
}

function clientToolsOf(value: unknown): RunClientToolWire[] {
	if (!Array.isArray(value)) {
		throw invalid('"clientTools" is a list.');
	}
	const tools: RunClientToolWire[] = [];
	for (const entry of value as unknown[]) {
		if (!isObject(entry) || typeof entry.name !== 'string' || entry.name === '' || typeof entry.description !== 'string' || !isObject(entry.inputSchema)) {
			throw invalid('Every client tool needs a "name", a "description" and an "inputSchema" object.');
		}
		if (!CATEGORIES.includes(entry.category as ToolCategoryWire)) {
			throw invalid(`A client tool's "category" is one of ${CATEGORIES.join(', ')}.`);
		}
		tools.push({
			name: entry.name,
			description: entry.description,
			inputSchema: entry.inputSchema,
			category: entry.category as ToolCategoryWire,
			liveExecute: entry.liveExecute === true ? true : undefined,
		});
	}
	return tools;
}

function sectionsOf(value: unknown): AcpPromptSection[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value)) {
		throw invalid('"instructions" is a list of sections.');
	}
	const sections: AcpPromptSection[] = [];
	for (const entry of value as unknown[]) {
		if (!isObject(entry) || typeof entry.id !== 'string' || typeof entry.text !== 'string') {
			throw invalid('Every instruction section needs an "id" and a "text".');
		}
		sections.push({
			id: entry.id,
			label: typeof entry.label === 'string' ? entry.label : undefined,
			text: entry.text,
			kind: entry.kind === 'fixed' || entry.kind === 'chat' ? entry.kind : undefined,
		});
	}
	return sections;
}

function promptOf(value: Record<string, unknown>): RunPromptWire {
	if (!Array.isArray(value.prompt) || value.prompt.length === 0) {
		throw invalid('The body needs a "prompt", a list of content blocks.');
	}
	const blocks: RunContentBlockWire[] = [];
	for (const entry of value.prompt as unknown[]) {
		const block = blockOf(entry);
		if (!block) {
			throw invalid('A prompt block is a text, image, resource_link or resource block.');
		}
		blocks.push(block);
	}
	if (value.model !== undefined && typeof value.model !== 'string') {
		throw invalid('"model" is a string.');
	}
	if (value.requestId !== undefined && typeof value.requestId !== 'string') {
		throw invalid('"requestId" is a string.');
	}
	return { prompt: blocks, model: value.model, instructions: sectionsOf(value.instructions), ...(value.requestId === undefined ? {} : { requestId: value.requestId }) };
}

function blockOf(entry: unknown): RunContentBlockWire | undefined {
	if (!isObject(entry)) {
		return undefined;
	}
	switch (entry.type) {
		case 'text':
			return typeof entry.text === 'string' ? { type: 'text', text: entry.text } : undefined;
		case 'image':
			return typeof entry.data === 'string' && typeof entry.mimeType === 'string' ? { type: 'image', data: entry.data, mimeType: entry.mimeType } : undefined;
		case 'resource_link':
			return typeof entry.uri === 'string' && typeof entry.name === 'string' ? { type: 'resource_link', uri: entry.uri, name: entry.name } : undefined;
		case 'resource': {
			const resource = entry.resource;
			return isObject(resource) && typeof resource.uri === 'string' && typeof resource.text === 'string'
				? { type: 'resource', resource: { uri: resource.uri, text: resource.text, mimeType: typeof resource.mimeType === 'string' ? resource.mimeType : undefined } }
				: undefined;
		}
		default:
			return undefined;
	}
}

function replyOf(value: Record<string, unknown>): RunReplyWire {
	const { id, permission, toolResult } = value;
	if (typeof id !== 'string' || id === '') {
		throw invalid('The body needs the "id" of the request it answers.');
	}
	if (isObject(permission)) {
		if (typeof permission.optionId === 'string') {
			return { id, permission: { optionId: permission.optionId } };
		}
		if (permission.cancelled === true) {
			return { id, permission: { cancelled: true } };
		}
		throw invalid('"permission" is an "optionId", or "cancelled": true.');
	}
	if (isObject(toolResult) && Array.isArray(toolResult.content)) {
		const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
		for (const entry of toolResult.content as unknown[]) {
			const block = blockOf(entry);
			if (block?.type !== 'text' && block?.type !== 'image') {
				throw invalid('A tool result holds text and image blocks.');
			}
			content.push(block);
		}
		return { id, toolResult: { content, isError: toolResult.isError === true ? true : undefined } };
	}
	throw invalid('The body needs a "permission" or a "toolResult".');
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function methodNotAllowed(response: http.ServerResponse, allow: readonly string[]): void {
	response.setHeader('Allow', allow.join(', '));
	sendError(response, 405, `This route takes ${allow.join(' or ')} only.`);
}

/** The error shape the other `/v1` routes use. */
function sendError(response: http.ServerResponse, status: number, message: string, code: string | null = null): void {
	if (response.headersSent) {
		if (!response.writableEnded) {
			response.end();
		}
		return;
	}
	sendJson(response, status, { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code, param: null } });
}

function sendJson(response: http.ServerResponse, status: number, value: unknown): void {
	const text = JSON.stringify(value);
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
	response.end(text);
}
