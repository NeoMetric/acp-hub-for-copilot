/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { HeadlessComposition } from '../../composition/headless';
import { resolveModel } from '../../core/accountNames';
import type { AgentAdapter } from '../../core/adapter';
import { modelInfosOf, modelsStateKey, type ModelEntry } from '../../core/modelInfo';
import { ClientFolders } from '../../core/clientFolders';
import { AdapterNotInstalledError } from '../../engine/acp/agentClient';
import type { ChatService } from '../../engine/chat/ChatService';
import { ChatError } from '../../engine/chat/ChatError';
import { firstMessageAfterReply, isHubCallId } from '../../engine/chat/messages';
import type { ControlSurface } from '../../engine/control/ControlService';
import { ModelNames } from '../../engine/models/modelNames';
import type { ChatMessage, ChatRequest, ChatRole, Part, PromptSection, ToolDef } from '../../engine/model/chat';
import type { StreamEvent } from '../../engine/model/stream';
import type { Log } from '../../engine/ports/host';
import type { ProviderControl } from '../../engine/providers/control';
import { ControlPage } from '../../ui/controlPage';
import type { ControlAction, ControlState, ModelsSurface, ServerSurface, UsageHistorySurface } from '../../ui/messages';
import { ACTION_ROUTE, EVENTS_ROUTE, STATE_ROUTE } from '../../ui/transport';
import { attachAhp } from '../ahp/endpoint';
import type { AhpHost } from '../ahp/host';
import { rememberExtras, ToolCallParking, type RequestExtras } from './host';
import { forwardProviderChat } from './providerRoute';
import { createModelsSurface, type ModelsSurfaceDeps } from './modelsSurface';
import { handleClientFolders } from './clientFoldersRoute';
import { handleRuns } from './runsRoute';
import { API_VERSION, SERVER_NAME, MODELS_REFRESH_ROUTE, SHUTDOWN_ROUTE, WARM_ROUTE, type AcpPromptSection, type AcpRequestExtras, type HealthWire, type ModelWire, type ModelsRefreshWire } from './wire';

/** The package version esbuild bakes into the bundle; it is undefined when the sources run unbundled. */
declare const __ACP_HUB_VERSION__: string | undefined;

/** The version `/health` names: the package's own, or 'dev' for a build that was never made. */
const VERSION = typeof __ACP_HUB_VERSION__ === 'undefined' ? 'dev' : __ACP_HUB_VERSION__;

/** The most a completion body may hold; a bigger one is refused rather than read into memory. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * The model id that names whatever the agent has selected. A chat-completions
 * client always sends a model, and an agent whose models could not be read
 * still has to be reachable.
 */
const AGENT_DEFAULT_MODEL = 'default';

/** The cookie a browser keeps once it has opened the control page with the token, since it cannot send the header. */
const SESSION_COOKIE = 'acp_hub_token';

/** How long that cookie lives; the token itself outlives server restarts, so the cookie may too. */
const SESSION_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

/** The `created` of every model: clients only need it stable, so the moment this process started serving will do. */
export const MODEL_CREATED = Math.floor(Date.now() / 1000);

/** How often an open stream writes a comment, so a proxy or a client's idle timer does not close it. */
const DEFAULT_KEEP_ALIVE_MS = 15_000;

/** The route prefix of one model by id; the id after it may hold a `/` of its own, as `claude/sonnet` does. */
const MODEL_ROUTE = '/v1/models/';

/** The finish reasons OpenAI clients understand. */
type FinishReason = 'stop' | 'tool_calls' | 'length';

/** One tool call a turn asked for, as the client receives it. */
interface TurnToolCall {
	readonly callId: string;
	readonly name: string;
	readonly input: unknown;
}

interface TurnUsage {
	readonly promptTokens: number;
	readonly cachedTokens: number;
	readonly outputTokens: number;
	readonly reasoningTokens?: number;
}

/** What the events of one turn said, gathered so the response can be written in one piece. */
interface TurnResult {
	text: string;
	reasoning: string;
	toolCalls: TurnToolCall[];
	usage?: TurnUsage;
	stopReason?: string;
	error?: string;
}

/** What a response does with the reply, beside the model that made it. */
interface ReplySettings {
	/** The model id the client sent, echoed in every chunk. */
	readonly model: string;
	/** The body asked for JSON, so a markdown fence around the answer comes off the non-stream one. */
	readonly unwrapJson: boolean;
	/** The stream's client asked for the usage in a chunk of its own. */
	readonly includeUsage: boolean;
}

export interface HttpServerOptions {
	/** The process's wiring: the host, the agents and their chat use cases. */
	readonly composition: HeadlessComposition;
	/** When set, every route but `GET /health` requires `Authorization: Bearer <token>`. */
	readonly token?: string;
	/** How long a client may take to return a tool call's result; {@link DEFAULT_TOOL_CALL_WAIT_MS} otherwise. */
	readonly toolCallWaitMs?: number;
	/** How often an open stream writes a keep-alive comment; {@link DEFAULT_KEEP_ALIVE_MS} otherwise. */
	readonly streamKeepAliveMs?: number;
	/** The control page; without it the server offers the chat surface alone. */
	readonly page?: ControlPageOptions;
	/** Stops the server when a client asks, over `POST /shutdown`; without it that route does not exist. */
	readonly onShutdown?: () => void;
	/** The folder the Agent Host Protocol endpoint keeps its files in; without it the server has no `/ahp` endpoint. */
	readonly ahpStore?: string;
	/** Called with the Agent Host Protocol host once it is attached. */
	readonly onAhp?: (host: AhpHost) => void;
}

/** Where the page's files are, and what it may ask this host to do. */
export interface ControlPageOptions {
	/** The operations the page drives: the same surface the VS Code sidebar drives. */
	readonly control: ControlSurface;
	/** Opens a URL the page shows as a link; the server logs it by default. */
	readonly openExternal?: (url: string) => Promise<void>;
	/** Copies text for the page; a server has no clipboard, so it logs it by default. */
	readonly copyToClipboard?: (text: string) => Promise<void>;
	/** What the page shows of this server, and lets the user change; without it the page has no server view. */
	readonly server?: ServerSurface;
	/** The key-based providers the page lists and edits; without it the page has no Providers section. */
	readonly providers?: ProviderControl;
	/** The built page bundle; `dist/sidebar.js`, beside `dist/server.js`, by default. */
	readonly bundle?: string;
	/** The page's stylesheet; `media/sidebar.css` next to the bundles by default. */
	readonly style?: string;
}

/** The page as the server runs it: the operations, and the two files it is made of. */
interface OpenPage {
	readonly control: ControlPage;
	readonly bundle: string;
	readonly style: string;
}

/**
 * The page's files: the bundle that sits beside the server's own bundle in
 * `dist/`, and the stylesheet in `media/`. A source checkout resolves them from
 * the working folder, which is where both builds put them too.
 */
function pageBundlePath(): string {
	return firstExisting([
		path.join(__dirname, '..', 'dist', 'sidebar.js'),
		path.join(__dirname, '..', '..', 'dist', 'sidebar.js'),
		path.join(process.cwd(), 'dist', 'sidebar.js'),
	]);
}

function pageStylePath(): string {
	return firstExisting([
		path.join(__dirname, '..', 'media', 'sidebar.css'),
		path.join(__dirname, '..', '..', '..', 'media', 'sidebar.css'),
		path.join(process.cwd(), 'media', 'sidebar.css'),
	]);
}

function firstExisting(candidates: readonly string[]): string {
	return candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0];
}

/** One control page over the operations it drives, with the host parts a server can offer. */
function openPage(options: ControlPageOptions, log: Log, models: ModelsSurface | undefined, usage: UsageHistorySurface | undefined): OpenPage {
	const control = new ControlPage(options.control, {
		openExternal: options.openExternal ?? (async url => { log(`The page shows this sign-in URL: ${url}`); }),
		copyToClipboard: options.copyToClipboard ?? (async text => { log(`The page asked to copy: ${text}`); }),
	}, models, usage, options.server, options.providers);
	return { control, bundle: options.bundle ?? pageBundlePath(), style: options.style ?? pageStylePath() };
}

/** What the Models page needs of the key-based providers, or nothing when the composition has none. */
function providerSource(composition: HeadlessComposition): ModelsSurfaceDeps['providers'] {
	const runtime = composition.providers;
	return runtime && {
		list: () => runtime.directory.list(),
		isEnabled: id => runtime.directory.isEnabled(id),
		savedOf: id => runtime.catalog.savedOf(id),
		refresh: id => runtime.catalog.refresh(id),
	};
}

/**
 * The engine behind an OpenAI-compatible surface: chat completions over SSE or
 * one JSON body, the model list, a health probe, and the control page the
 * sidebar is built from. The client of a request runs the tools the agent calls,
 * so the endpoint returns `tool_calls` and the next request brings their results
 * back.
 */
export function createServer(options: HttpServerOptions): http.Server {
	const { composition, token } = options;
	const parking = new ToolCallParking(options.toolCallWaitMs, composition.host.log);
	const names = new ModelNames(composition.host.state);
	const catalog = new ModelCatalog(composition, names);
	const usable = async (adapter: AgentAdapter): Promise<boolean> => {
		const service = composition.serviceOf(adapter.id);
		return service !== undefined && service.enabled && await isInstalled(service, composition);
	};
	const models = options.page && createModelsSurface({ adapters: composition.adapters, usable, names, source: catalog, providers: providerSource(composition) });
	const page = options.page ? openPage(options.page, composition.host.log, models, composition.usageHistory) : undefined;
	const context: ServerContext = {
		composition,
		catalog,
		usable,
		token,
		parking,
		page,
		onShutdown: options.onShutdown,
		keepAliveMs: options.streamKeepAliveMs ?? DEFAULT_KEEP_ALIVE_MS,
		aliasNotes: new Set(),
	};
	const server = http.createServer((request, response) => {
		void handle(context, request, response);
	});
	// A stopped server has no client left to answer a parked call, so its timers
	// must not re-drive an agent on the way out.
	server.on('close', () => parking.dispose());
	if (composition.runs && options.ahpStore) {
		const ahp = attachAhp(server, { runs: composition.runs, token, storeDir: options.ahpStore, clientFolders: composition.clientFolders ?? new ClientFolders(), log: composition.host.log });
		options.onAhp?.(ahp);
	}
	return server;
}

/** What every handler of a request needs from the server that owns it. */
interface ServerContext {
	readonly composition: HeadlessComposition;
	readonly catalog: ModelCatalog;
	/** Whether an agent is enabled and on this machine, which decides that it is offered. */
	readonly usable: (adapter: AgentAdapter) => Promise<boolean>;
	readonly token: string | undefined;
	readonly parking: ToolCallParking;
	readonly page: OpenPage | undefined;
	readonly onShutdown: (() => void) | undefined;
	/** How often an open stream writes a keep-alive comment. */
	readonly keepAliveMs: number;
	/** The old prefixes already reported in the log, as `<account key>/<prefix>`, so each is reported once per run. */
	readonly aliasNotes: Set<string>;
}

async function handle(context: ServerContext, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
	const { composition, catalog, usable, token, page, onShutdown } = context;
	try {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1');
		const pathname = normalisePath(url.pathname);
		const route = canonicalRoute(pathname);
		const method = request.method ?? 'GET';
		// A browser sends no credentials on its preflight, so it is answered before the token is checked.
		if (method === 'OPTIONS') {
			sendPreflight(response);
			return;
		}
		// The health probe is what a process manager reads, before it has any token.
		if (route === '/health' && method === 'GET') {
			await sendHealth(composition, response);
			return;
		}
		// Every `/v1` answer is readable from any page, since the token, not the origin, is what guards it.
		if (route.startsWith('/v1')) {
			allowAnyOrigin(response);
		}
		// A browser cannot send the header, so `/?token=...` trades the token for a cookie and drops it from the URL.
		if (page && token !== undefined && method === 'GET' && pathname === '/' && sameToken(url.searchParams.get('token') ?? undefined, token)) {
			response.writeHead(302, {
				Location: '/',
				'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Strict`,
				'Cache-Control': 'no-store',
				'Referrer-Policy': 'no-referrer',
			});
			response.end();
			return;
		}
		if (token !== undefined && !carriesToken(request, token)) {
			response.setHeader('WWW-Authenticate', 'Bearer');
			sendError(response, 401, 'A bearer token is required; send it as "Authorization: Bearer <token>".', 'invalid_request_error', 'invalid_api_key');
			return;
		}
		// Every `/v1` answer is readable from any page, since the token, not the origin, is what guards it.
		if (route.startsWith('/v1')) {
			allowAnyOrigin(response);
		}
		if (onShutdown && method === 'POST' && pathname === SHUTDOWN_ROUTE) {
			// The answer goes out before the server closes, so the caller learns that it was heard.
			response.once('finish', onShutdown);
			sendJson(response, 202, { status: 'stopping' });
			return;
		}
		if (page && method === 'GET' && pathname === '/') {
			sendPage(response);
			return;
		}
		if (page && method === 'GET' && pathname === '/sidebar.js') {
			await sendFile(response, page.bundle, 'text/javascript; charset=utf-8');
			return;
		}
		if (page && method === 'GET' && pathname === '/sidebar.css') {
			await sendFile(response, page.style, 'text/css; charset=utf-8');
			return;
		}
		if (page && method === 'GET' && pathname.startsWith(FONT_ROUTE)) {
			const name = fontName(pathname.slice(FONT_ROUTE.length));
			if (name === undefined) {
				sendError(response, 404, `No route for ${method} ${pathname}.`, 'invalid_request_error', 'not_found');
				return;
			}
			await sendFile(response, path.join(path.dirname(page.style), 'fonts', name), 'font/woff2');
			return;
		}
		if (pathname === STATE_ROUTE && method === 'GET') {
			sendJson(response, 200, page ? await page.control.state() : { agents: [] });
			return;
		}
		if (pathname === EVENTS_ROUTE && method === 'GET') {
			if (page) {
				streamState(page.control, response);
			} else {
				sendError(response, 404, 'This server has no control page.', 'invalid_request_error', 'not_found');
			}
			return;
		}
		if (pathname === ACTION_ROUTE && method === 'POST') {
			if (!page) {
				sendError(response, 404, 'This server has no control page.', 'invalid_request_error', 'not_found');
				return;
			}
			await runAction(page.control, request, response);
			return;
		}
		if (route === MODELS_REFRESH_ROUTE) {
			if (method !== 'POST') {
				methodNotAllowed(response, ['POST']);
				return;
			}
			const refreshed = await catalog.refreshAll(usable);
			refreshed.push(...await refreshProviders(composition));
			sendJson(response, 200, { refreshed } satisfies ModelsRefreshWire);
			return;
		}
		if (route === '/v1/models') {
			if (method !== 'GET') {
				methodNotAllowed(response, ['GET']);
				return;
			}
			await sendModels(catalog, composition, response);
			return;
		}
		if (route.startsWith(MODEL_ROUTE)) {
			if (method !== 'GET') {
				methodNotAllowed(response, ['GET']);
				return;
			}
			await sendModel(catalog, composition, route.slice(MODEL_ROUTE.length), response);
			return;
		}
		if (route === WARM_ROUTE) {
			if (method !== 'POST') {
				methodNotAllowed(response, ['POST']);
				return;
			}
			await warmAgents(composition, response);
			return;
		}
		if (route === '/v1/chat/completions') {
			if (method !== 'POST') {
				methodNotAllowed(response, ['POST']);
				return;
			}
			await complete(context, request, response);
			return;
		}
		if (composition.runs && await handleRuns(composition.runs, route, method, request, response, context.keepAliveMs)) {
			return;
		}
		if (composition.clientFolders && await handleClientFolders(composition.clientFolders, route, method, request, response)) {
			return;
		}
		sendUnknownRoute(response, route, { page: page !== undefined, shutdown: onShutdown !== undefined }, `${method} ${pathname}`);
	} catch (error) {
		composition.host.log(`An HTTP request failed: ${messageOf(error)}`, 'error');
		sendError(response, 500, messageOf(error), 'server_error', 'internal_error');
	}
}

/** A path without its trailing slashes, so `/v1/models/` is the route `/v1/models`; `/` stays itself. */
function normalisePath(pathname: string): string {
	const trimmed = pathname.replace(/\/+$/, '');
	return trimmed.length > 0 ? trimmed : '/';
}

/** The canonical route of a path: the unversioned names some clients send mean the `/v1` ones. */
function canonicalRoute(pathname: string): string {
	if (pathname === '/models' || pathname.startsWith('/models/')) {
		return `/v1${pathname}`;
	}
	return pathname === '/chat/completions' ? '/v1/chat/completions' : pathname;
}

/** The CORS answer a browser's preflight needs, so a page on another port may call this server. */
function sendPreflight(response: http.ServerResponse): void {
	response.writeHead(204, {
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Chat-Id, X-Acp-Cwd',
	});
	response.end();
}

/** Lets any origin read a `/v1` answer; the token, not the origin, is what guards those routes. */
function allowAnyOrigin(response: http.ServerResponse): void {
	if (!response.headersSent) {
		response.setHeader('Access-Control-Allow-Origin', '*');
	}
}

/** Answers a route this server knows with the method it takes, and any other path with a 404. */
function sendUnknownRoute(response: http.ServerResponse, route: string, available: { readonly page: boolean; readonly shutdown: boolean }, request: string): void {
	const allow = methodsOf(route, available);
	if (allow.length > 0) {
		methodNotAllowed(response, allow);
		return;
	}
	sendError(response, 404, `No route for ${request}.`, 'invalid_request_error', 'not_found');
}

/** The methods a canonical route takes, or none when this server does not serve it. */
function methodsOf(route: string, available: { readonly page: boolean; readonly shutdown: boolean }): readonly string[] {
	if (route.startsWith(MODEL_ROUTE)) {
		return ['GET'];
	}
	if (route.startsWith(FONT_ROUTE)) {
		return available.page ? ['GET'] : [];
	}
	switch (route) {
		case '/health':
		case '/v1/models':
		case STATE_ROUTE:
		case EVENTS_ROUTE:
			return ['GET'];
		case WARM_ROUTE:
		case ACTION_ROUTE:
		case '/v1/chat/completions':
			return ['POST'];
		case SHUTDOWN_ROUTE:
			return available.shutdown ? ['POST'] : [];
		case '/':
		case '/sidebar.js':
		case '/sidebar.css':
			return available.page ? ['GET'] : [];
		default:
			return [];
	}
}

/** Tells a client that a route it named exists, but not for the method it sent. */
function methodNotAllowed(response: http.ServerResponse, allow: readonly string[]): void {
	response.setHeader('Allow', allow.join(', '));
	sendError(response, 405, `This route takes ${allow.join(' or ')} only.`, 'invalid_request_error', 'method_not_allowed');
}

const FONT_ROUTE = '/fonts/';

/** The font file a request names, or nothing when the name is not a plain `.woff2` file name. */
function fontName(encoded: string): string | undefined {
	let name: string;
	try {
		name = decodeURIComponent(encoded);
	} catch {
		return undefined;
	}
	return /^[A-Za-z0-9-]+\.woff2$/.test(name) ? name : undefined;
}

/** `GET /`: the shell the page's bundle and stylesheet load into. */
function sendPage(response: http.ServerResponse): void {
	const body = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="/sidebar.css">
<title>ACP Hub</title>
</head>
<body>
<div id="root"></div>
<script src="/sidebar.js"></script>
</body>
</html>`;
	response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
	response.end(body);
}

/** One file the page loads, or a message that names the build it is missing from. */
async function sendFile(response: http.ServerResponse, file: string, contentType: string): Promise<void> {
	let body: Buffer;
	try {
		body = await fs.promises.readFile(file);
	} catch {
		sendError(response, 404, `The page file ${file} is not there; run "npm run compile" first.`, 'invalid_request_error', 'not_found');
		return;
	}
	response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': body.byteLength });
	response.end(body);
}

/** `POST /api/action`: one action the page sent, run against the same operations the sidebar uses. */
async function runAction(page: ControlPage, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
	let body: Record<string, unknown>;
	try {
		body = await readBody(request);
	} catch (error) {
		sendError(response, 400, messageOf(error), 'invalid_request_error', 'invalid_body');
		return;
	}
	if (typeof body.type !== 'string') {
		sendError(response, 400, 'The action has no "type".', 'invalid_request_error', 'invalid_body');
		return;
	}
	await page.handle(body as unknown as ControlAction);
	sendJson(response, 200, { ok: true });
}

/** `GET /api/events`: the state now, then every change, as server-sent events. */
function streamState(page: ControlPage, response: http.ServerResponse): void {
	response.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache',
		'Connection': 'keep-alive',
	});
	const send = (state: ControlState): void => {
		if (!response.writableEnded && !response.destroyed) {
			response.write(`data: ${JSON.stringify(state)}\n\n`);
		}
	};
	// Subscribed before the first snapshot is read, so a change that lands while
	// it is built still reaches this client.
	const unsubscribe = page.onState(send);
	response.on('close', unsubscribe);
	void page.state().then(send, () => {
		unsubscribe();
		send({ agents: [] });
		response.end();
	});
}

/** `GET /health`: who the server is, the agents, whether each is installed, and how many chat sessions are open. */
async function sendHealth(composition: HeadlessComposition, response: http.ServerResponse): Promise<void> {
	const agents: HealthWire['agents'] = [];
	let openSessions = 0;
	for (const adapter of composition.adapters) {
		const service = composition.serviceOf(adapter.id);
		const sessions = service?.openSessions ?? 0;
		openSessions += sessions;
		agents.push({ id: adapter.id, installed: service !== undefined && await isInstalled(service, composition), openSessions: sessions });
	}
	const health: HealthWire = { status: 'ok', name: SERVER_NAME, version: VERSION, apiVersion: API_VERSION, openSessions, agents, runs: true };
	sendJson(response, 200, health);
}

/** `GET /v1/models`: one entry per agent and model, so two agents' models cannot collide. */
async function sendModels(catalog: ModelCatalog, composition: HeadlessComposition, response: http.ServerResponse): Promise<void> {
	const data: ModelWire[] = [];
	for (const adapter of composition.adapters) {
		if (await offers(adapter, composition)) {
			data.push(...await publishedModelsOf(adapter, catalog));
		}
	}
	data.push(...await providerModels(composition));
	sendJson(response, 200, { object: 'list', data });
}

/** The models of every enabled provider, looked up in parallel; a provider that fails adds none, so the list never fails because of one. */
async function providerModels(composition: HeadlessComposition): Promise<ModelWire[]> {
	const providers = composition.providers;
	if (!providers) {
		return [];
	}
	const lists = await Promise.all(providers.directory.list()
		.filter(provider => providers.directory.isEnabled(provider.id))
		.map(provider => providers.catalog.modelsOf(provider.id).catch(() => [])));
	return lists.flat();
}

/** Reads the models of every enabled provider again, and answers the provider ids that gave a list. */
async function refreshProviders(composition: HeadlessComposition): Promise<string[]> {
	const providers = composition.providers;
	if (!providers) {
		return [];
	}
	const enabled = providers.directory.list().filter(provider => providers.directory.isEnabled(provider.id));
	const lists = await Promise.all(enabled.map(provider => providers.catalog.refresh(provider.id).catch(() => [])));
	return enabled.filter((_, index) => lists[index].length > 0).map(provider => provider.id);
}

/** `GET /v1/models/{id}`: one model, whose id may carry a `/` of its own, as `claude/sonnet` does. */
async function sendModel(catalog: ModelCatalog, composition: HeadlessComposition, encodedId: string, response: http.ServerResponse): Promise<void> {
	const id = decodePath(encodedId);
	const hit = id === undefined ? undefined : resolveModel(composition.prefixOwners(), id);
	if (hit) {
		// An old prefix finds the model under the account's current one.
		const published = `${hit.owner.prefix}/${hit.model}`;
		const adapter = hit.owner.kind === 'agent' ? composition.adapters.find(item => item.id === hit.owner.key) : undefined;
		if (adapter && await offers(adapter, composition)) {
			const found = (await publishedModelsOf(adapter, catalog)).find(model => model.id === published);
			if (found) {
				sendJson(response, 200, found);
				return;
			}
		}
		const providers = composition.providers;
		const provider = hit.owner.kind === 'provider' ? providers?.directory.find(hit.owner.key) : undefined;
		if (providers && provider && providers.directory.isEnabled(provider.id)) {
			const found = (await providers.catalog.modelsOf(provider.id).catch(() => [])).find(model => model.id === published);
			if (found) {
				sendJson(response, 200, found);
				return;
			}
		}
	}
	sendError(response, 404, `There is no model "${id ?? encodedId}".`, 'invalid_request_error', 'model_not_found');
}

/** Whether the agent is enabled and installed, which is what makes its models offerable. */
async function offers(adapter: AgentAdapter, composition: HeadlessComposition): Promise<boolean> {
	// A disabled agent is not offered; asking whether it is installed would start it.
	const service = composition.serviceOf(adapter.id);
	return service !== undefined && service.enabled && await isInstalled(service, composition);
}

/** The models of one agent, or the one entry an agent whose models cannot be read still answers to, since a client always sends a model. */
async function publishedModelsOf(adapter: AgentAdapter, catalog: ModelCatalog): Promise<ModelWire[]> {
	const models = await catalog.modelsOf(adapter);
	if (models.length > 0) {
		return models;
	}
	const { prefix } = catalog.accountOf(adapter.id);
	return [{ id: `${prefix}/${AGENT_DEFAULT_MODEL}`, object: 'model', created: MODEL_CREATED, owned_by: prefix }];
}

/** A path segment as its own text, or `undefined` when it is not valid percent-encoding. */
function decodePath(value: string): string | undefined {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

/**
 * The models of every agent, saved in the shared store: a saved list answers at
 * once, so a cold or unreachable agent cannot empty the picker, and the lookup
 * behind that answer keeps the saved list current. One lookup per agent runs at
 * a time, however many requests ask for it.
 */
export class ModelCatalog {

	/** The lookups in flight, by agent id, so a burst of requests asks the agent once. */
	private readonly lookups = new Map<string, Promise<ModelEntry[]>>();

	constructor(private readonly composition: HeadlessComposition, private readonly names: ModelNames) { }

	/** The models of one agent as the wire publishes them: the saved copy when there is one, the agent's own otherwise. */
	async modelsOf(adapter: AgentAdapter): Promise<ModelWire[]> {
		const saved = this.savedOf(adapter.id);
		if (saved.length > 0) {
			void this.lookup(adapter).catch(() => undefined);
			return saved.map(entry => this.wireOf(adapter.id, entry));
		}
		const entries = await this.lookup(adapter);
		return entries.map(entry => this.wireOf(adapter.id, entry));
	}

	/** What the account's models publish under, and the name its owner gave it. */
	accountOf(key: string): { prefix: string; name: string } {
		const owner = this.composition.prefixOwners().find(candidate => candidate.key === key);
		return { prefix: owner?.prefix ?? key, name: owner?.name ?? '' };
	}

	/** Asks the agent for its models now, saving what it answers. */
	refresh(adapter: AgentAdapter): Promise<ModelEntry[]> {
		return this.lookup(adapter, true);
	}

	/** Reads the models of every agent `usable` allows again, and answers the agent ids that gave a list. */
	async refreshAll(usable: (adapter: AgentAdapter) => Promise<boolean>): Promise<string[]> {
		const refreshed: string[] = [];
		for (const adapter of this.composition.adapters) {
			if (await usable(adapter) && (await this.refresh(adapter)).length > 0) {
				refreshed.push(adapter.id);
			}
		}
		return refreshed;
	}

	/** The models saved for the agent, in the shape this server publishes them in; reading them never starts the agent. */
	savedOf(agentId: string): ModelEntry[] {
		const saved = this.composition.host.state.get<unknown>(modelsStateKey(agentId));
		// A list saved in a shape this server does not know is ignored rather than published broken.
		return Array.isArray(saved) ? saved.filter(isModelEntry) : [];
	}

	/** Reads the models from a warm session and saves them, joining the lookup the agent already has in flight. */
	private lookup(adapter: AgentAdapter, fresh = false): Promise<ModelEntry[]> {
		const running = this.lookups.get(adapter.id);
		if (running) {
			return running;
		}
		const lookup = this.readModels(adapter, fresh).finally(() => this.lookups.delete(adapter.id));
		this.lookups.set(adapter.id, lookup);
		return lookup;
	}

	private async readModels(adapter: AgentAdapter, fresh: boolean): Promise<ModelEntry[]> {
		const { composition } = this;
		const service = composition.serviceOf(adapter.id);
		if (!service) {
			return [];
		}
		try {
			const session = await (fresh ? service.reopenWarmSession() : service.openWarmSession());
			const entries = modelInfosOf(adapter, session, composition.reportedWindowsOf?.(adapter.id)) ?? [];
			if (entries.length > 0) {
				await composition.host.state.update(modelsStateKey(adapter.id), entries);
			}
			return entries;
		} catch (error) {
			if (!(error instanceof AdapterNotInstalledError)) {
				composition.host.log(`Could not read the models of ${adapter.id}: ${messageOf(error)}`, 'warn');
			}
			return [];
		}
	}

	/** One model as the wire carries it, with the window the agent reported for it when it has. */
	private wireOf(agentId: string, entry: ModelEntry): ModelWire {
		const { info } = entry;
		const reported = this.composition.reportedWindowsOf?.(agentId)?.get(entry.value);
		const window = reported !== undefined && reported > info.maxOutputTokens ? reported : info.maxInputTokens + info.maxOutputTokens;
		const { prefix, name } = this.accountOf(agentId);
		return {
			id: `${prefix}/${entry.value}`,
			object: 'model',
			created: MODEL_CREATED,
			owned_by: prefix,
			acp: { ...info, name: this.names.modelName(agentId, entry.value, info.name), efforts: Array.isArray(info.efforts) ? info.efforts : [], maxInputTokens: window - info.maxOutputTokens, account: agentId, accountName: name },
		};
	}
}

/** Whether a saved value is a model this server can publish. */
function isModelEntry(value: unknown): value is ModelEntry {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const { value: model, info } = value as { value?: unknown; info?: unknown };
	if (typeof model !== 'string' || typeof info !== 'object' || info === null) {
		return false;
	}
	const wire = info as { name?: unknown; maxInputTokens?: unknown; maxOutputTokens?: unknown };
	return typeof wire.name === 'string' && typeof wire.maxInputTokens === 'number' && typeof wire.maxOutputTokens === 'number';
}

/** Whether the agent is on this machine; asking for its client reads no more than the install and the settings. */
async function isInstalled(service: ChatService, composition: HeadlessComposition): Promise<boolean> {
	try {
		await service.client();
		return true;
	} catch (error) {
		if (!(error instanceof AdapterNotInstalledError)) {
			composition.host.log(`Could not open the ${service.adapter.id} agent: ${messageOf(error)}`, 'warn');
		}
		return false;
	}
}

/**
 * `POST /v1/warm`: starts every enabled agent's process, so the first chat from
 * any folder does not wait for it. The answer does not wait for the agents; one
 * that is not installed is left alone.
 */
async function warmAgents(composition: HeadlessComposition, response: http.ServerResponse): Promise<void> {
	const agents: string[] = [];
	for (const adapter of composition.adapters) {
		const service = composition.serviceOf(adapter.id);
		if (!service?.enabled) {
			continue;
		}
		agents.push(adapter.id);
		void service.start().catch(error => {
			if (!(error instanceof AdapterNotInstalledError)) {
				composition.host.log(`Could not start the ${adapter.id} agent: ${messageOf(error)}`, 'warn');
			}
		});
	}
	sendJson(response, 202, { agents });
}

/** `POST /v1/chat/completions`, streaming or not, over the agent the model id names. */
async function complete(context: ServerContext, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
	const { composition, parking } = context;
	const started = Date.now();
	let body: Record<string, unknown>;
	let bytes: number;
	try {
		({ body, bytes } = await readJsonBody(request));
	} catch (error) {
		sendError(response, 400, messageOf(error), 'invalid_request_error', 'invalid_body');
		return;
	}
	const model = typeof body.model === 'string' ? body.model.trim() : '';
	const split = splitModelId(model);
	const account = typeof body.acp === 'object' && body.acp !== null && typeof (body.acp as { account?: unknown }).account === 'string' && (body.acp as { account: string }).account.length > 0
		? (body.acp as { account: string }).account
		: undefined;
	// With an account the key decides, so a key that no account has is refused rather than sent to the prefix's owner.
	const target = split && resolveModel(composition.prefixOwners(), model, account);
	if (split && target?.viaAlias) {
		const note = `${target.owner.key}/${split.agentId}`;
		if (!context.aliasNotes.has(note)) {
			context.aliasNotes.add(note);
			composition.host.log(`\`${model}\` reached the account now named ${target.owner.displayName} through its old prefix.`, 'info');
		}
	}
	// A provider's chat branches off before any agent-path check; provider and agent ids never collide.
	const provider = target?.owner.kind === 'provider' ? composition.providers?.directory.find(target.owner.key) : undefined;
	if (target && provider && composition.providers) {
		if (!composition.providers.directory.isEnabled(provider.id)) {
			sendError(response, 404, `The provider of model "${model}" is disabled; enable it on the control page.`, 'invalid_request_error', 'model_not_found');
			return;
		}
		await forwardProviderChat({
			runtime: composition.providers,
			provider,
			model: target.model,
			publicModel: model,
			body,
			request,
			response,
			keepAliveMs: context.keepAliveMs,
			version: VERSION,
			log: composition.host.log,
		});
		return;
	}
	// The sampling knobs a client sends — temperature, top_p, max_tokens, stop, seed
	// and the rest — are accepted and ignored: the agent owns its own sampling.
	const unsupported = unsupportedOf(body);
	if (unsupported !== undefined) {
		sendError(response, 400, unsupported, 'invalid_request_error', 'unsupported_parameter');
		return;
	}
	if (!split) {
		sendError(response, 404, `Unknown model "${model}"; a model id looks like "<agentId>/<modelId>".`, 'invalid_request_error', 'model_not_found');
		return;
	}
	const service = target?.owner.kind === 'agent' ? composition.serviceOf(target.owner.key) : undefined;
	if (!target && account === undefined && composition.serviceOf(split.agentId)) {
		// An installed agent with no stored account has no prefix owner yet; the hint is to add one.
		sendError(response, 404, `The agent of model "${model}" is turned off or has no account; turn it on or add an account on the control page to use it.`, 'invalid_request_error', 'model_not_found');
		return;
	}
	if (!target || !service) {
		const unknown = account === undefined ? `agent "${split.agentId}"` : `account "${account}"`;
		sendError(response, 404, `Unknown ${unknown} in model "${model}".`, 'invalid_request_error', 'model_not_found');
		return;
	}
	// A disabled agent is refused before its install is probed, so the user is told to enable it
	// rather than to install what they already have.
	if (!service.enabled) {
		sendError(response, 404, `The agent of model "${model}" is turned off or has no account; turn it on or add an account on the control page to use it.`, 'invalid_request_error', 'model_not_found');
		return;
	}
	if (!await isInstalled(service, composition)) {
		sendError(response, 404, `The agent of model "${model}" is not installed; install it from the ACP Hub sidebar.`, 'invalid_request_error', 'model_not_found');
		return;
	}
	const messages = messagesOf(body.messages);
	// One line to tell how much the window sent and how long reading it took, before the agent is asked.
	composition.host.log(`Chat request: model ${model}, ${messages.length} message(s), ${(bytes / 1024).toFixed(1)} KB, read in ${Date.now() - started} ms`, 'debug');
	const chatRequest = chatRequestOf(composition, request, body, messages, toolsOf(body), target.model);
	// A turn the client continues after a tool call carries that call's result;
	// a call another chat is running is refused rather than allowed to resume
	// the wrong turn, while one this chat has given up on is answered afresh.
	const unpaid = takeToolResults(parking, chatRequest.chatId, messages);
	if (unpaid !== undefined) {
		sendError(response, 400, `No tool call "${unpaid}" is waiting for a result in this chat; it may have ended, or belong to another chat.`, 'invalid_request_error', 'tool_call_not_found');
		return;
	}
	// A turn the client continues after a tool call may arrive without its user
	// message again; anything else has to say something to the agent.
	const continuesATurn = messages.some(message => message.role === 'user' || message.parts.some(part => part.type === 'tool-result'));
	if (!continuesATurn) {
		sendError(response, 400, 'The request has no user message.', 'invalid_request_error', 'invalid_messages');
		return;
	}
	const client: TurnClient = {
		toolCall: event => parkTurnToolCall(parking, service, chatRequest, event, composition.host.log),
		disconnected: () => parking.clear(chatRequest.chatId),
	};
	const settings: ReplySettings = {
		model,
		unwrapJson: jsonRuleOf(body.response_format) !== undefined,
		includeUsage: isObject(body.stream_options) && body.stream_options.include_usage === true,
	};
	if (body.stream === true) {
		await stream(service, chatRequest, settings, response, client, context.keepAliveMs);
		return;
	}
	await collect(service, chatRequest, settings, response, client);
}

/** What a response does when its turn hands it a call, or its client goes away. */
interface TurnClient {
	/** Keeps a call the response handed to the client, so a later request can settle it. */
	readonly toolCall: (event: Extract<StreamEvent, { type: 'tool-call' }>) => void;
	/** The client left while the turn ran, so no result for the calls of this response can come. */
	readonly disconnected: () => void;
}

/**
 * Builds the engine's request from the body. The engine keys the chat's session on
 * the session key the client sent, so a chat and each of its sub-agents keep
 * sessions of their own; when the client sends none the host names the chat, as it
 * does for a stock client, and the engine is given that name. The chat's id for
 * its figures is read from the extras by the host, and is untouched here.
 */
function chatRequestOf(composition: HeadlessComposition, request: http.IncomingMessage, body: Record<string, unknown>, messages: readonly ChatMessage[], tools: readonly ToolDef[], model: string): ChatRequest {
	const extras: RequestExtras = {
		acp: acpExtrasOf(body.acp),
		headers: { chatId: headerOf(request, 'x-chat-id'), cwd: headerOf(request, 'x-acp-cwd') },
	};
	const draft: ChatRequest = {
		chatId: '',
		cwd: '',
		messages,
		tools,
		model: model === AGENT_DEFAULT_MODEL ? undefined : model,
		effort: effortOf(body.reasoning_effort),
		systemPrompt: promptOf(body, messages, extras),
		...(extras.acp?.instructions === undefined ? {} : { instructions: extras.acp.instructions }),
		...(extras.acp?.transientTail === undefined ? {} : { transientTail: extras.acp.transientTail }),
	};
	rememberExtras(draft, extras);
	// A stock OpenAI client sends no session key, so the host names the chat by its
	// folder and its opening words; the engine must then be given that name.
	const identity = composition.host.chatIdentity(draft);
	const named: ChatRequest = { ...draft, chatId: trimmedOf(extras.acp?.sessionKey) ?? identity.id, cwd: identity.cwd };
	rememberExtras(named, extras);
	return named;
}

/** A name the body sent, when it holds more than whitespace. */
function trimmedOf(value: string | undefined): string | undefined {
	const text = value?.trim();
	return text ? text : undefined;
}

/** The `acp` field of a body, narrowed to the context a chat sends. */
function acpExtrasOf(value: unknown): AcpRequestExtras {
	if (!isObject(value)) {
		return {};
	}
	const text = (field: unknown): string | undefined => typeof field === 'string' && field.length > 0 ? field : undefined;
	const folders = stringsOf(value.workspaceFolders);
	return {
		account: text(value.account),
		sessionKey: text(value.sessionKey),
		chatId: text(value.chatId),
		label: text(value.label),
		cwd: text(value.cwd),
		workspaceFolders: folders,
		systemPrompt: isObject(value.systemPrompt) && Array.isArray(value.systemPrompt.sections) ? { sections: value.systemPrompt.sections.flatMap(sectionOf) } : undefined,
		systemGuidance: text(value.systemGuidance),
		chatContext: text(value.chatContext),
		readOnlyTools: stringsOf(value.readOnlyTools),
		instructions: text(value.instructions),
		transientTail: Number.isSafeInteger(value.transientTail) && (value.transientTail as number) >= 0 ? value.transientTail as number : undefined,
	};
}

/** The strings of a list the body sent; anything else in it is dropped. */
function stringsOf(value: unknown): string[] | undefined {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;
}

/** One section of the client's prompt; an entry with no id or no text, or with a kind this server does not know, is dropped. */
function sectionOf(value: unknown): AcpPromptSection[] {
	if (!isObject(value) || typeof value.id !== 'string' || value.id.length === 0 || typeof value.text !== 'string' || value.text.length === 0) {
		return [];
	}
	if (value.kind !== undefined && value.kind !== 'fixed' && value.kind !== 'chat') {
		return [];
	}
	return [{
		id: value.id,
		...(typeof value.label === 'string' && value.label.length > 0 ? { label: value.label } : {}),
		text: value.text,
		...(value.kind === undefined ? {} : { kind: value.kind }),
	}];
}

/** The effort the client picked for the turn, which is the engine's own name for it. */
function effortOf(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The sections the engine is given: the client's own, or its older single guidance, or a
 * stock client's system message as one section; then what the body's `response_format`
 * and `tool_choice` ask of the reply, as a last section.
 */
function promptOf(body: Record<string, unknown>, messages: readonly ChatMessage[], extras: RequestExtras): PromptSection[] | undefined {
	const sent = extras.acp?.systemPrompt?.sections ?? [];
	// A client that sends no `acp` extras is a stock one: its own system message is the guidance that
	// tells the model where it works. A client with extras names its guidance itself, and may send none on purpose.
	const own = isObject(body.acp) ? extras.acp?.systemGuidance : systemTextOf(messages);
	const sections: PromptSection[] = sent.length > 0 ? [...sent] : own ? [{ id: 'guidance', text: own }] : [];
	const rules = replyRulesOf(body).join('\n\n');
	if (rules.length > 0) {
		sections.push({ id: 'reply-rules', text: rules });
	}
	return sections.length > 0 ? sections : undefined;
}

/** What the body asks of the reply's shape, as instructions the agent reads with its own guidance. */
function replyRulesOf(body: Record<string, unknown>): string[] {
	const rules: string[] = [];
	const json = jsonRuleOf(body.response_format);
	if (json !== undefined) {
		rules.push(json);
	}
	if (body.tool_choice === 'required') {
		rules.push('You must call one of the tools offered in this request before you answer.');
	}
	return rules;
}

/** The instruction that makes a reply JSON only, with the schema when the body names one. */
function jsonRuleOf(value: unknown): string | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const only = 'Reply with ONLY a single valid JSON value: no prose before or after it, and no markdown code fence.';
	if (value.type === 'json_object') {
		return only;
	}
	if (value.type !== 'json_schema') {
		return undefined;
	}
	const schema = isObject(value.json_schema) ? value.json_schema.schema : undefined;
	return schema === undefined ? only : `${only} It must conform to this JSON schema:\n${JSON.stringify(schema)}`;
}

/** The message that refuses a parameter this server cannot honour, or `undefined` when the body asks nothing of the kind. */
function unsupportedOf(body: Record<string, unknown>): string | undefined {
	const choices = body.n;
	if (typeof choices === 'number' && choices > 1) {
		return `This server answers one choice per request: "n" must be 1, not ${choices}.`;
	}
	return undefined;
}

/**
 * Takes the calls whose results this request returns, so their timers cannot
 * fail them afterwards, and names the first one another chat is running.
 *
 * A call this chat no longer holds is not refused: the client did answer, only
 * after the hub had given the call up, so the answer is carried into the next
 * turn rather than thrown away. A call the hub never made is none of those: the
 * client made it itself, after a notice of its own, and the engine forwards it
 * with the notice.
 */
function takeToolResults(parking: ToolCallParking, chatId: string, messages: ChatMessage[]): string | undefined {
	// Results before the agent's last reply answered earlier requests of the same turn; their calls are settled.
	// A call the client made after one of its notices is no reply, so the results ahead of it still count.
	const afterReply = firstMessageAfterReply(messages);
	const results = messages.slice(afterReply).flatMap(message => message.parts.filter((part): part is Extract<Part, { type: 'tool-result' }> => part.type === 'tool-result'));
	for (const result of results) {
		if (parking.heldElsewhere(chatId, result.callId)) {
			return result.callId;
		}
	}
	if (results.length === 0) {
		return undefined;
	}
	if (!messages.some(message => message.role === 'assistant')) {
		// No reply of this chat stands before the results, so no call of it can be the one they answer.
		return results[0].callId;
	}
	const late = results.filter(result => !parking.has(chatId, result.callId) && isHubCallId(result.callId));
	for (const result of results) {
		parking.take(chatId, result.callId);
	}
	if (late.length > 0) {
		adoptLateResults(messages, late);
	}
	return undefined;
}

/**
 * Folds the results of calls this chat had already given up on into the words
 * of the messages that carried them. A call the hub failed after its wait, and
 * a user who answered the question it asked afterwards, would otherwise have
 * what they said dropped with the call: the next turn answers it as the user's
 * own message instead.
 */
function adoptLateResults(messages: ChatMessage[], late: readonly Extract<Part, { type: 'tool-result' }>[]): void {
	const adopted = new Set<Part>(late);
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		const own = message.parts.filter((part): part is Extract<Part, { type: 'tool-result' }> => part.type === 'tool-result' && adopted.has(part));
		if (own.length === 0) {
			continue;
		}
		const parts = message.parts.filter(part => !adopted.has(part));
		parts.push({ type: 'text', text: own.map(lateResultText).join('\n\n') }, ...own.flatMap(result => result.content.filter((part): part is Extract<Part, { type: 'image' }> => part.type === 'image')));
		messages[index] = { ...message, parts };
	}
}

/** What the agent is told about one result that arrived after its chat had stopped waiting for it. */
function lateResultText(result: Extract<Part, { type: 'tool-result' }>): string {
	const text = result.content.map(part => part.type === 'text' ? part.text : '').filter(line => line.length > 0).join('\n');
	const outcome = result.isError === true ? ', and reports an error' : '';
	return `The result of tool call ${result.callId} arrived after this chat had stopped waiting for it${outcome}:${text.length > 0 ? `\n${text}` : ' (it carried no text)'}`;
}

/** One JSON body: the turn is followed to its end, or to the tool calls the client has to run. */
async function collect(service: ChatService, request: ChatRequest, settings: ReplySettings, response: http.ServerResponse, client: TurnClient): Promise<void> {
	const turn = emptyTurn();
	const controller = new AbortController();
	const disconnected = (): void => {
		client.disconnected();
		controller.abort();
	};
	response.on('close', disconnected);
	try {
		await service.respond(request, event => {
			gather(turn, event);
			if (event.type === 'tool-call') {
				client.toolCall(event);
			}
		}, controller.signal);
	} catch (error) {
		sendFailure(response, error);
		return;
	} finally {
		// A client that stays connected while the turn parks on a tool call is not
		// a disconnect: the next request continues that turn.
		response.off('close', disconnected);
	}
	// A turn that reported an error has no content to hand over: the client is told instead.
	if (turn.error !== undefined) {
		sendError(response, 500, turn.error, 'server_error', 'engine_error');
		return;
	}
	if (settings.unwrapJson) {
		turn.text = stripFence(turn.text);
	}
	sendJson(response, 200, completionOf(turn, settings.model));
}

/**
 * SSE: a role chunk, the deltas of the turn, a chunk that ends the choice, and
 * `[DONE]`. A turn that fails writes its error as one chunk instead of an end,
 * and a client that asked for the usage gets it after the choice.
 */
async function stream(service: ChatService, request: ChatRequest, settings: ReplySettings, response: http.ServerResponse, client: TurnClient, keepAliveMs: number): Promise<void> {
	response.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache',
		'Connection': 'keep-alive',
	});
	const id = `chatcmpl-${randomUUID()}`;
	const created = Math.floor(Date.now() / 1000);
	const turn = emptyTurn();
	const controller = new AbortController();
	const write = (chunk: unknown): void => {
		if (!response.writableEnded && !response.destroyed) {
			response.write(`data: ${JSON.stringify(chunk)}\n\n`);
		}
	};
	const keepAlive = setInterval(() => {
		if (!response.writableEnded && !response.destroyed) {
			response.write(': keep-alive\n\n');
		}
	}, keepAliveMs);
	keepAlive.unref();
	const stopKeepAlive = (): void => clearInterval(keepAlive);
	const disconnected = (): void => {
		client.disconnected();
		controller.abort();
	};
	response.on('close', stopKeepAlive);
	response.on('close', disconnected);
	write(chunkOf(id, created, settings.model, { role: 'assistant' }, null));
	let failure: string | undefined;
	try {
		await service.respond(request, event => {
			gather(turn, event);
			if (event.type === 'text') {
				write(chunkOf(id, created, settings.model, { content: event.text }, null));
			} else if (event.type === 'thought') {
				write(chunkOf(id, created, settings.model, { reasoning_content: event.text }, null));
			} else if (event.type === 'tool-call') {
				client.toolCall(event);
				write(chunkOf(id, created, settings.model, { tool_calls: [toolCallDelta(turn.toolCalls.length - 1, event)] }, null));
			}
		}, controller.signal);
	} catch (error) {
		failure = messageOf(error);
	} finally {
		response.off('close', disconnected);
		response.off('close', stopKeepAlive);
		stopKeepAlive();
	}
	// A turn that failed leaves no finish behind: the client learns why, and the stream ends.
	const failed = failure ?? turn.error;
	if (failed !== undefined) {
		write(errorEventOf(failed));
		endStream(response);
		return;
	}
	write(chunkOf(id, created, settings.model, {}, finishOf(turn)));
	if (settings.includeUsage && turn.usage) {
		write(usageChunkOf(id, created, settings.model, usageOf(turn.usage)));
	}
	endStream(response);
}

/** Ends an SSE response after its last event; a client that already left has nothing to end. */
function endStream(response: http.ServerResponse): void {
	if (!response.writableEnded && !response.destroyed) {
		response.write('data: [DONE]\n\n');
		response.end();
	}
}

/** The one event a failed stream carries: the body's error shape, with `[DONE]` after it and no finish. */
function errorEventOf(message: string): unknown {
	return { error: { message, type: 'server_error', code: 'engine_error', param: null } };
}

/** The final chunk of a stream whose client asked for the usage: no choices, as OpenAI sends it. */
function usageChunkOf(id: string, created: number, model: string, usage: unknown): unknown {
	return { id, object: 'chat.completion.chunk', created, model, choices: [], usage };
}

/** Keeps a call the response just handed to the client, so its result can be matched. */
function parkTurnToolCall(parking: ToolCallParking, service: ChatService, request: ChatRequest, event: Extract<StreamEvent, { type: 'tool-call' }>, log: Log): void {
	parking.park(request.chatId, event, () => {
		void failParkedToolCall(parking, service, request, event, log);
	}, service.toolWaitMs);
}

/**
 * The client never returned a result. The agent is told the call failed, the
 * way the workbench tells it a tool did, so the engine settles the call instead
 * of holding it; what the agent says next has no response to stream into.
 */
async function failParkedToolCall(parking: ToolCallParking, service: ChatService, request: ChatRequest, call: Extract<StreamEvent, { type: 'tool-call' }>, log: Log): Promise<void> {
	// The conversation the client would have sent had it answered: the call, then its result.
	const continued: ChatRequest = {
		...request,
		messages: [
			...request.messages,
			{ role: 'assistant', parts: [{ type: 'tool-call', callId: call.callId, name: call.name, input: call.input }] },
			{ role: 'user', parts: [{ type: 'tool-result', callId: call.callId, content: [{ type: 'text', text: 'The client did not return a result for this tool call in time.' }], isError: true }] },
		],
	};
	try {
		await service.respond(continued, event => {
			if (event.type === 'tool-call') {
				parkTurnToolCall(parking, service, continued, event, log);
			}
		}, new AbortController().signal);
	} catch (error) {
		log(`Could not fail the expired tool call ${call.callId} of chat ${request.chatId}: ${messageOf(error)}`, 'warn');
	}
}

function emptyTurn(): TurnResult {
	return { text: '', reasoning: '', toolCalls: [] };
}

/** Keeps what one event of the turn said, for the body written once the turn is done. */
function gather(turn: TurnResult, event: StreamEvent): void {
	switch (event.type) {
		case 'text':
			turn.text += event.text;
			return;
		case 'thought':
			turn.reasoning += event.text;
			return;
		case 'tool-call':
			turn.toolCalls.push({ callId: event.callId, name: event.name, input: event.input });
			return;
		case 'usage':
			turn.usage = { promptTokens: event.promptTokens, cachedTokens: event.cachedTokens, outputTokens: event.outputTokens, reasoningTokens: event.reasoningTokens };
			return;
		case 'done':
			turn.stopReason = event.stopReason;
			return;
		case 'error':
			turn.error = event.message;
			return;
	}
}

/** The finish reason a client reads: the calls it has to run, a reply the token limit cut short, or a plain stop. */
function finishOf(turn: TurnResult): FinishReason {
	// A turn that parked on a tool call ends its response without a stop reason.
	if (turn.toolCalls.length > 0) {
		return 'tool_calls';
	}
	return turn.stopReason === 'max_tokens' ? 'length' : 'stop';
}

/** The text of a reply a model wrapped in a markdown fence, since a body asked for JSON carries the JSON alone. */
function stripFence(text: string): string {
	const match = /^\s*```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/.exec(text);
	return match ? match[1] : text;
}

function completionOf(turn: TurnResult, model: string): unknown {
	const message: Record<string, unknown> = { role: 'assistant', content: turn.text.length > 0 ? turn.text : null };
	if (turn.reasoning.length > 0) {
		message.reasoning_content = turn.reasoning;
	}
	if (turn.toolCalls.length > 0) {
		message.tool_calls = turn.toolCalls.map(call => ({ id: call.callId, type: 'function', function: { name: call.name, arguments: argumentsOf(call.input) } }));
	}
	return {
		id: `chatcmpl-${randomUUID()}`,
		object: 'chat.completion',
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, message, finish_reason: finishOf(turn) }],
		...(turn.usage ? { usage: usageOf(turn.usage) } : {}),
	};
}

function chunkOf(id: string, created: number, model: string, delta: Record<string, unknown>, finishReason: FinishReason | null): unknown {
	return {
		id,
		object: 'chat.completion.chunk',
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function toolCallDelta(index: number, event: Extract<StreamEvent, { type: 'tool-call' }>): unknown {
	return { index, id: event.callId, type: 'function', function: { name: event.name, arguments: argumentsOf(event.input) } };
}

function argumentsOf(input: unknown): string {
	if (typeof input === 'string') {
		return input;
	}
	return JSON.stringify(input ?? {});
}

function usageOf(usage: TurnUsage): unknown {
	return {
		prompt_tokens: usage.promptTokens,
		completion_tokens: usage.outputTokens,
		total_tokens: usage.promptTokens + usage.outputTokens,
		...(usage.cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: usage.cachedTokens } } : {}),
		completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
	};
}

/** What the system (or developer) messages of a request say, or `undefined` when they say nothing. */
function systemTextOf(messages: readonly ChatMessage[]): string | undefined {
	const text = messages
		.filter(message => message.role === 'system')
		.flatMap(message => message.parts)
		.flatMap(part => part.type === 'text' ? [part.text] : [])
		.join('\n\n')
		.trim();
	return text.length > 0 ? text : undefined;
}

/** The messages of the body as the engine's own: text, tool calls, and the results the client ran. */
function messagesOf(value: unknown): ChatMessage[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const messages: ChatMessage[] = [];
	for (const entry of value) {
		if (!isObject(entry)) {
			continue;
		}
		const role = roleOf(entry.role);
		if (!role) {
			continue;
		}
		const parts = partsOf(entry, role);
		if (parts.length === 0) {
			continue;
		}
		const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : undefined;
		// The engine carries a tool's output in a user message, as the workbench
		// sends it, so a `tool` message becomes one the turn can settle its call
		// from; the engine's own turn reads no tool role.
		messages.push({ role: role === 'tool' ? 'user' : role, parts, ...(name ? { name } : {}) });
	}
	return messages;
}

function roleOf(value: unknown): ChatRole | undefined {
	// `developer` is OpenAI's newer name for the system message, `function` its older name for a tool result.
	return value === 'system' || value === 'developer' ? 'system'
		: value === 'tool' || value === 'function' ? 'tool'
			: value === 'user' || value === 'assistant' ? value
				: undefined;
}

function partsOf(message: Record<string, unknown>, role: ChatRole): Part[] {
	const parts: Part[] = [];
	// A `tool` message's content is the tool's output, which belongs inside its
	// result part, not beside it as text the user said.
	if (role !== 'tool') {
		if (typeof message.content === 'string') {
			// An empty user message keeps its place: a client may send one it emptied of text the agent does not need.
			if (message.content.length > 0 || role === 'user') {
				parts.push({ type: 'text', text: message.content });
			}
		} else if (Array.isArray(message.content)) {
			parts.push(...contentPartsOf(message.content, role === 'user'));
		}
	}
	if (role === 'assistant' && Array.isArray(message.tool_calls)) {
		for (const call of message.tool_calls) {
			if (!isObject(call) || typeof call.id !== 'string' || !isObject(call.function) || typeof call.function.name !== 'string') {
				continue;
			}
			parts.push({ type: 'tool-call', callId: call.id, name: call.function.name, input: call.function.arguments === undefined ? {} : parseArguments(call.function.arguments) });
		}
	}
	if (role === 'tool') {
		const content = contentPartsOf(message.content, true);
		// A tool result always says something: an empty output is an empty text part.
		if (content.length === 0) {
			content.push({ type: 'text', text: '' });
		}
		const text = textOfParts(content);
		// An older client names the call of a `function` message by the function itself.
		const callId = typeof message.tool_call_id === 'string' && message.tool_call_id.length > 0 ? message.tool_call_id
			: typeof message.name === 'string' ? message.name : '';
		parts.push({ type: 'tool-result', callId, content, ...(isErrorText(text) ? { isError: true } : {}) });
	}
	return parts;
}

/**
 * The parts of a message's content array: its text, and — where a client may
 * send one — each image, as a `data:` URL. A part this server cannot hand the
 * agent becomes a note saying so, rather than vanishing without trace.
 */
function contentPartsOf(value: unknown, images: boolean): Part[] {
	if (typeof value === 'string') {
		return value.length > 0 ? [{ type: 'text', text: value }] : [];
	}
	if (!Array.isArray(value)) {
		return [];
	}
	const parts: Part[] = [];
	for (const item of value) {
		if (!isObject(item)) {
			continue;
		}
		const type = typeof item.type === 'string' ? item.type : '';
		if (type === 'text' && typeof item.text === 'string') {
			parts.push({ type: 'text', text: item.text });
			continue;
		}
		const image = images ? imageOf(item) : undefined;
		if (image) {
			parts.push(image);
			continue;
		}
		if (type === 'image_url' || type === 'input_audio' || type === 'file') {
			parts.push(omittedPartOf(type));
		}
	}
	return parts;
}

/** What the agent is told about a part it cannot read, so it knows the user sent something more than the text. */
function omittedPartOf(type: string): Part {
	return { type: 'text', text: `[An attachment of type ${type} was omitted: the agent cannot read it.]` };
}

/** The image of one content part, whose URL a client sends inline as base64. */
function imageOf(item: Record<string, unknown>): Part | undefined {
	if (item.type !== 'image_url') {
		return undefined;
	}
	const url = typeof item.image_url === 'string' ? item.image_url
		: isObject(item.image_url) && typeof item.image_url.url === 'string' ? item.image_url.url
			: undefined;
	const match = url === undefined ? null : /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
	if (!match) {
		return undefined;
	}
	return { type: 'image', mimeType: match[1], data: Buffer.from(match[2], 'base64') };
}

function textOfParts(parts: readonly Part[]): string {
	return parts.map(part => part.type === 'text' ? part.text : '').join('\n');
}

/** A client that ran a tool and failed it says so in the text: `error: …`, as MCP results do. */
function isErrorText(text: string): boolean {
	return /^\s*error\s*:/i.test(text);
}

function parseArguments(value: unknown): unknown {
	if (typeof value !== 'string') {
		return value;
	}
	try {
		return JSON.parse(value);
	} catch {
		// An agent may have answered with text that is not JSON; the call still carries it.
		return value;
	}
}

/** The tools the body offers, narrowed to the one `tool_choice` names and emptied by `none`. */
function toolsOf(body: Record<string, unknown>): ToolDef[] {
	const readOnly = new Set(acpExtrasOf(body.acp).readOnlyTools ?? []);
	const declared = declaredToolsOf(body).map(tool => readOnly.has(tool.name) ? { ...tool, readOnly: true } : tool);
	const chosen = chosenToolOf(body);
	if (chosen === 'none') {
		return [];
	}
	return chosen === undefined ? declared : declared.filter(tool => tool.name === chosen);
}

/** The tool declarations of a body: `tools`, and the `functions` an older client sends in their place. */
function declaredToolsOf(body: Record<string, unknown>): ToolDef[] {
	const declared: ToolDef[] = [];
	for (const entry of arrayOf(body.tools)) {
		if (isObject(entry) && isObject(entry.function)) {
			declareTool(declared, entry.function);
		}
	}
	for (const entry of arrayOf(body.functions)) {
		if (isObject(entry)) {
			declareTool(declared, entry);
		}
	}
	return declared;
}

/** One declaration as an agent reads a tool, when it names one. */
function declareTool(declared: ToolDef[], fn: Record<string, unknown>): void {
	if (typeof fn.name !== 'string' || fn.name.length === 0) {
		return;
	}
	declared.push({
		name: fn.name,
		description: typeof fn.description === 'string' ? fn.description : '',
		inputSchema: fn.parameters ?? { type: 'object', properties: {} },
	});
}

/** The one tool `tool_choice` names, `none`, or nothing for any of them; `function_call` is its older name. */
function chosenToolOf(body: Record<string, unknown>): string | undefined {
	const choice = body.tool_choice ?? body.function_call;
	if (choice === 'none') {
		return 'none';
	}
	if (!isObject(choice)) {
		return undefined;
	}
	if (isObject(choice.function) && typeof choice.function.name === 'string') {
		return choice.function.name;
	}
	return typeof choice.name === 'string' ? choice.name : undefined;
}

function arrayOf(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

function splitModelId(model: string): { agentId: string; model: string } | undefined {
	const at = model.indexOf('/');
	if (at <= 0 || at === model.length - 1) {
		return undefined;
	}
	return { agentId: model.slice(0, at), model: model.slice(at + 1) };
}

async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
	return (await readJsonBody(request)).body;
}

/** The body a request carries, and how many bytes it was, so a chat request can report what it cost to read. */
export async function readJsonBody(request: http.IncomingMessage): Promise<{ body: Record<string, unknown>; bytes: number }> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_BODY_BYTES) {
			throw new Error(`The request body is larger than ${MAX_BODY_BYTES} bytes.`);
		}
		chunks.push(buffer);
	}
	const text = Buffer.concat(chunks).toString('utf8');
	if (text.trim().length === 0) {
		throw new Error('The request body is empty.');
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error('The request body is not valid JSON.');
	}
	if (!isObject(parsed)) {
		throw new Error('The request body is not a JSON object.');
	}
	return { body: parsed, bytes: size };
}

function headerOf(request: http.IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	const text = (Array.isArray(value) ? value[0] : value)?.trim();
	return text ? text : undefined;
}

/** A request is let in by the bearer header, or by the cookie a browser got from `/?token=...`. */
export function carriesToken(request: http.IncomingMessage, token: string): boolean {
	return carriesBearer(request, token) || (fromOwnPage(request) && sameToken(cookieToken(request), token));
}

/**
 * Whether the request names no other origin. A browser sends the cookie on any
 * request to this host, whatever port the page that made it came from, so the
 * cookie only speaks for the user when the page is this server's own.
 */
function fromOwnPage(request: http.IncomingMessage): boolean {
	const origin = headerOf(request, 'origin');
	return origin === undefined || origin === `http://${headerOf(request, 'host')}`;
}

function cookieToken(request: http.IncomingMessage): string | undefined {
	for (const pair of headerOf(request, 'cookie')?.split(';') ?? []) {
		const at = pair.indexOf('=');
		if (at > 0 && pair.slice(0, at).trim() === SESSION_COOKIE) {
			try {
				return decodeURIComponent(pair.slice(at + 1).trim());
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

export function sameToken(offered: string | undefined, token: string): boolean {
	if (offered === undefined) {
		return false;
	}
	const actual = Buffer.from(offered);
	const expected = Buffer.from(token);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function carriesBearer(request: http.IncomingMessage, token: string): boolean {
	const header = headerOf(request, 'authorization');
	if (!header) {
		return false;
	}
	const expected = Buffer.from(`Bearer ${token}`);
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sendFailure(response: http.ServerResponse, error: unknown): void {
	if (error instanceof AdapterNotInstalledError) {
		sendError(response, 404, error.message, 'invalid_request_error', 'model_not_found');
		return;
	}
	if (error instanceof ChatError) {
		sendError(response, 400, error.message, 'invalid_request_error', 'chat_error');
		return;
	}
	sendError(response, 500, messageOf(error), 'server_error', 'engine_error');
}

/** The error shape OpenAI clients read: `{ error: { message, type, code, param } }`. */
function sendError(response: http.ServerResponse, status: number, message: string, type: string, code: string | null): void {
	if (response.headersSent) {
		if (!response.writableEnded) {
			response.end();
		}
		return;
	}
	sendJson(response, status, { error: { message, type, code, param: null } });
}

function sendJson(response: http.ServerResponse, status: number, value: unknown): void {
	const body = JSON.stringify(value);
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
	response.end(body);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
