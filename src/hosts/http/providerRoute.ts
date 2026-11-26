import type * as http from 'node:http';
import { openAiUsageOf, type ProviderError } from '../../core/provider';
import type { ConfiguredProvider } from '../../engine/providers/directory';
import { conversationIdOf, redactKey, upstreamBodyOf, upstreamHeadersOf } from '../../engine/providers/requestBody';
import type { ProviderRuntime } from '../../engine/providers/runtime';
import { rewriteDataLine, rewriteReply, SseLineReader } from '../../engine/providers/sse';
import type { Log } from '../../engine/ports/host';

/** How long the upstream may take to answer with headers; a reply that has started has no total limit. */
export const PROVIDER_HEADERS_TIMEOUT_MS = 120_000;

export interface ProviderChatInput {
	readonly runtime: ProviderRuntime;
	readonly provider: ConfiguredProvider;
	/** The provider's own model id. */
	readonly model: string;
	/** `<providerId>/<model>`, what the client sees. */
	readonly publicModel: string;
	readonly body: Record<string, unknown>;
	readonly request: http.IncomingMessage;
	readonly response: http.ServerResponse;
	readonly keepAliveMs: number;
	readonly version: string;
	readonly log: Log;
	readonly headersTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function headerOf(request: http.IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return Array.isArray(value) ? value[0] : value;
}

/** The error shape OpenAI clients read, with the key already out of the message. */
function sendError(response: http.ServerResponse, status: number, message: string, type: string, code: string): void {
	if (response.headersSent) {
		if (!response.writableEnded) {
			response.end();
		}
		return;
	}
	const body = JSON.stringify({ error: { message, type, code, param: null } });
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
	response.end(body);
}

function defaultTypeOf(status: number): string {
	return status >= 500 ? 'server_error' : 'invalid_request_error';
}

function upstreamMessageOf(parsed: unknown, text: string, status: number): string {
	if (isRecord(parsed)) {
		if (isRecord(parsed.error) && typeof parsed.error.message === 'string' && parsed.error.message) {
			return parsed.error.message;
		}
		if (typeof parsed.message === 'string' && parsed.message) {
			return parsed.message;
		}
	}
	const trimmed = text.trim().slice(0, 500);
	return trimmed || `The provider answered ${status}.`;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function errorOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function forwardProviderChat(input: ProviderChatInput): Promise<void> {
	const { runtime, provider, model, publicModel, body, request, response, log } = input;
	const call = await runtime.directory.callOf(provider.id);
	if (!call) {
		sendError(response, 401, `The provider ${provider.displayName} has no API key; add one on the control page.`, 'invalid_request_error', 'invalid_api_key');
		return;
	}
	const key = call.key;
	const redact = (text: string): string => redactKey(text, key);
	const streaming = body.stream === true;
	const keepUsageChunk = isRecord(body.stream_options) && body.stream_options.include_usage === true;
	const acp = isRecord(body.acp) ? body.acp : undefined;
	const workspace = (typeof acp?.cwd === 'string' && acp.cwd ? acp.cwd : undefined) ?? headerOf(request, 'x-acp-cwd');
	const turn = {
		conversationId: conversationIdOf({ header: headerOf(request, 'x-chat-id'), acp, providerId: provider.id, messages: body.messages }),
		model,
		...(typeof body.reasoning_effort === 'string' ? { effort: body.reasoning_effort } : {}),
	};
	const baseBody = upstreamBodyOf(body, model);
	const upstreamBody = provider.adapter.prepareBody?.(baseBody, turn) ?? baseBody;
	const headers = upstreamHeadersOf({
		key,
		stream: streaming,
		version: input.version,
		adapterHeaders: provider.adapter.requestHeaders?.(turn) ?? {},
		extra: call.headers,
	});

	const controller = new AbortController();
	let timedOut = false;
	const gone = (): boolean => response.destroyed || (controller.signal.aborted && !timedOut);
	const onClose = (): void => {
		if (!response.writableFinished) {
			controller.abort();
		}
	};
	response.on('close', onClose);
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, input.headersTimeoutMs ?? PROVIDER_HEADERS_TIMEOUT_MS);
	let keepAlive: NodeJS.Timeout | undefined;
	try {
		let upstream: Response;
		try {
			upstream = await call.fetch(`${call.baseUrl}/chat/completions`, {
				method: 'POST',
				headers,
				body: JSON.stringify(upstreamBody),
				signal: controller.signal,
			});
		} catch (error) {
			if (gone()) {
				return;
			}
			const reason = timedOut ? `did not answer within ${Math.round((input.headersTimeoutMs ?? PROVIDER_HEADERS_TIMEOUT_MS) / 1000)} seconds` : `could not be reached: ${errorOf(error)}`;
			const message = redact(`The provider ${provider.displayName} ${reason}.`);
			log(`Provider ${provider.id}: ${message}`, 'warn');
			sendError(response, timedOut ? 504 : 502, message, 'server_error', 'provider_error');
			return;
		} finally {
			clearTimeout(timer);
		}

		if (!upstream.ok) {
			await answerFailure(upstream);
			return;
		}
		if (!streaming) {
			await answerReply(upstream);
			return;
		}
		await answerStream(upstream);
	} finally {
		clearTimeout(timer);
		if (keepAlive) {
			clearInterval(keepAlive);
		}
		response.off('close', onClose);
	}

	async function answerFailure(upstream: Response): Promise<void> {
		let text: string;
		try {
			text = await upstream.text();
		} catch {
			text = '';
		}
		if (gone()) {
			return;
		}
		const parsed = parseJson(text);
		const mapped: ProviderError | undefined = provider.adapter.mapError?.(upstream.status, parsed);
		const status = mapped?.status ?? upstream.status;
		const message = redact(mapped?.message ?? upstreamMessageOf(parsed, text, upstream.status));
		log(`Provider ${provider.id} answered ${upstream.status}: ${message}`, 'warn');
		sendError(response, status, message, mapped?.type ?? defaultTypeOf(status), mapped?.code ?? 'provider_error');
	}

	function record(usage: unknown): void {
		if (usage === undefined) {
			return;
		}
		const mapped = (provider.adapter.usageOf ?? openAiUsageOf)(usage);
		if (mapped) {
			runtime.recordTurn(provider.id, mapped, workspace);
		}
	}

	async function answerReply(upstream: Response): Promise<void> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await upstream.text());
		} catch (error) {
			if (!gone()) {
				const message = redact(`The provider ${provider.displayName} sent a reply that is not JSON: ${errorOf(error)}`);
				log(`Provider ${provider.id}: ${message}`, 'warn');
				sendError(response, 502, message, 'server_error', 'provider_error');
			}
			return;
		}
		if (gone()) {
			return;
		}
		const { reply, usage } = rewriteReply(parsed, publicModel);
		const text = JSON.stringify(reply);
		response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
		response.end(text);
		record(usage);
	}

	async function answerStream(upstream: Response): Promise<void> {
		response.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache',
			'Connection': 'keep-alive',
		});
		keepAlive = setInterval(() => {
			if (!response.writableEnded && !response.destroyed) {
				response.write(': keep-alive\n\n');
			}
		}, input.keepAliveMs);
		keepAlive.unref();
		const decoder = new TextDecoder();
		const lines = new SseLineReader();
		let usage: unknown;
		const emit = (line: string): void => {
			const result = rewriteDataLine(line, publicModel, keepUsageChunk);
			if (result.usage !== undefined) {
				usage = result.usage;
			}
			if (result.line !== undefined && !response.destroyed) {
				response.write(`${result.line}\n`);
			}
		};
		try {
			const reader = upstream.body?.getReader();
			if (reader) {
				for (let part = await reader.read(); !part.done; part = await reader.read()) {
					lines.push(decoder.decode(part.value, { stream: true })).forEach(emit);
				}
			}
			lines.push(decoder.decode()).forEach(emit);
			lines.end().forEach(emit);
		} catch (error) {
			if (gone()) {
				return;
			}
			const message = redact(`The stream from ${provider.displayName} failed: ${errorOf(error)}`);
			log(`Provider ${provider.id}: ${message}`, 'warn');
			if (!response.writableEnded) {
				response.write(`data: ${JSON.stringify({ error: { message, type: 'server_error', code: 'provider_error', param: null } })}\n\n`);
				response.write('data: [DONE]\n\n');
				response.end();
			}
			return;
		}
		if (gone()) {
			return;
		}
		response.end();
		record(usage);
	}
}
