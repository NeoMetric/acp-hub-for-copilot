import type { EffortWire } from '../hosts/http/wire';
import type { UsageReading } from './adapter';
import type { AcpTokenUsage } from './protocol';

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT = 16_384;

export function providerIdOf(idPrefix: string, label: string): string {
	const slug = label.trim().toLowerCase().replace(/[ -]+/g, '-');
	return slug ? `${idPrefix}-${slug}` : idPrefix;
}

/** The registry data of a provider type, as `registry/providers.json` holds it. */
export interface ProviderTypeEntry {
	type: string;
	idPrefix: string;
	displayName: string;
	defaultBaseUrl: string;
	keyPrefix?: string;
	keyHelpUrl?: string;
	/** A few model values of the type, shown as examples when an account is added. */
	exampleModels?: string[];
}

export interface ProviderAdapter {
	/** Stable type id, as stored in a provider record. */
	readonly type: string;
	/** Start of every provider id of this type. */
	readonly idPrefix: string;
	readonly displayName: string;
	/** Ends in /v1; requests go to `${baseUrl}/chat/completions`. */
	readonly defaultBaseUrl: string;
	/** A key without it only warns, as validateApiKey does. */
	readonly keyPrefix?: string;
	/** Where the card says to get a key. */
	readonly keyHelpUrl?: string;
	readonly exampleModels?: readonly string[];

	/** Every chat model the key can use, with what the picker needs. */
	listModels(call: ProviderCall, signal: AbortSignal): Promise<ProviderModel[]>;
	/** Whether the key is accepted; defaults to a listModels call. For an API whose list is public. */
	checkKey?(call: ProviderCall, signal: AbortSignal): Promise<KeyCheck>;
	/** Headers this type adds to a chat request, from neutral turn facts. */
	requestHeaders?(turn: ProviderTurn): Record<string, string>;
	/** Field quirks on the outgoing body (for example where the effort goes). Returns the body to send. */
	prepareBody?(body: Record<string, unknown>, turn: ProviderTurn): Record<string, unknown>;
	/** Reads the `usage` block of a reply; absent uses the OpenAI mapping. */
	usageOf?(usage: unknown): AcpTokenUsage | undefined;
	/** Plan meters for the card, for a type whose API reports them. */
	readMeters?(call: ProviderCall, signal: AbortSignal): Promise<UsageReading | undefined>;
	/** Turns an upstream failure into the error the client sees; undefined keeps the default mapping. */
	mapError?(status: number, body: unknown): ProviderError | undefined;
}

export interface ProviderCall {
	readonly baseUrl: string;
	readonly key: string;
	readonly headers: Record<string, string>;
	readonly fetch: typeof fetch;
}

export interface ProviderTurn {
	readonly conversationId: string;
	readonly model: string;
	readonly effort?: string;
}

export interface ProviderModel {
	readonly id: string;
	readonly name: string;
	readonly contextWindow?: number;
	readonly maxOutputTokens?: number;
	readonly toolCalling: boolean;
	readonly imageInput: boolean;
	readonly efforts: readonly string[];
	readonly family?: string;
}

export type KeyCheck = { ok: true } | { ok: false; rejected: boolean; message: string };

export interface ProviderError {
	readonly status: number;
	readonly message: string;
	readonly type: string;
	readonly code?: string;
}

/** Adapters throw this for a non-2xx answer. */
export class ProviderHttpError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
		this.name = 'ProviderHttpError';
	}
}

function count(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

/** The OpenAI `usage` block, with cached and cache-write tokens taken out of the input so the counts never overlap. */
export function openAiUsageOf(usage: unknown): AcpTokenUsage | undefined {
	const block = recordOf(usage);
	const prompt = count(block?.prompt_tokens);
	const completion = count(block?.completion_tokens);
	if (prompt === undefined && completion === undefined) {
		return undefined;
	}
	const promptDetails = recordOf(block?.prompt_tokens_details);
	const cachedRead = count(promptDetails?.cached_tokens) ?? 0;
	const cachedWrite = count(promptDetails?.cache_write_tokens) ?? 0;
	const reasoning = count(recordOf(block?.completion_tokens_details)?.reasoning_tokens);
	const promptTotal = prompt ?? 0;
	const output = completion ?? 0;
	return {
		inputTokens: Math.max(0, promptTotal - cachedRead - cachedWrite),
		cachedReadTokens: cachedRead,
		cachedWriteTokens: cachedWrite,
		outputTokens: output,
		totalTokens: promptTotal + output,
		...(reasoning === undefined ? {} : { reasoningOutputTokens: reasoning }),
	};
}

export function effortWiresOf(efforts: readonly string[]): EffortWire[] {
	return efforts.map(value => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1), description: '' }));
}

export function defaultEffortOf(efforts: readonly string[]): string | undefined {
	return efforts.includes('medium') ? 'medium' : efforts[0];
}

/** The headers with `layer` on top: a name in the layer replaces any earlier name that differs only in case. */
export function layerHeaders(base: Record<string, string>, layer: Record<string, string>): Record<string, string> {
	const out = { ...base };
	for (const [name, value] of Object.entries(layer)) {
		for (const existing of Object.keys(out)) {
			if (existing.toLowerCase() === name.toLowerCase()) {
				delete out[existing];
			}
		}
		out[name] = value;
	}
	return out;
}
