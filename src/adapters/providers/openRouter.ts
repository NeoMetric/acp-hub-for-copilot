import { createHash } from 'node:crypto';
import { ProviderHttpError, layerHeaders, type KeyCheck, type ProviderAdapter, type ProviderCall, type ProviderModel, type ProviderTypeEntry } from '../../core/provider';

type Json = Record<string, unknown>;

const EFFORTS = ['low', 'medium', 'high'];

function recordOf(value: unknown): Json | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined;
}

function numberOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' && value !== '' ? value : undefined;
}

function stringsOf(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function messageOf(body: unknown): string | undefined {
	return stringOf(recordOf(recordOf(body)?.error)?.message) ?? stringOf(recordOf(body)?.message);
}

async function getJson(call: ProviderCall, path: string, signal: AbortSignal): Promise<unknown> {
	const response = await call.fetch(`${call.baseUrl}${path}`, {
		method: 'GET',
		headers: layerHeaders(call.headers, { Authorization: `Bearer ${call.key}`, Accept: 'application/json' }),
		signal,
	});
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}
	if (!response.ok) {
		throw new ProviderHttpError(response.status, messageOf(body) ?? `HTTP ${response.status}`);
	}
	return body;
}

function modelOf(item: unknown): ProviderModel | undefined {
	const entry = recordOf(item);
	const id = stringOf(entry?.id);
	if (!entry || !id) {
		return undefined;
	}
	const architecture = recordOf(entry.architecture);
	if (!stringsOf(architecture?.output_modalities).includes('text')) {
		return undefined;
	}
	const parameters = stringsOf(entry.supported_parameters);
	return {
		id,
		name: stringOf(entry.name) ?? id,
		contextWindow: numberOf(entry.context_length),
		maxOutputTokens: numberOf(recordOf(entry.top_provider)?.max_completion_tokens),
		toolCalling: parameters.includes('tools'),
		imageInput: stringsOf(architecture?.input_modalities).includes('image'),
		efforts: parameters.includes('reasoning') ? EFFORTS : [],
	};
}

export const openRouterBehaviour: Omit<ProviderAdapter, keyof ProviderTypeEntry> = {
	async listModels(call, signal) {
		const data = recordOf(await getJson(call, '/models', signal))?.data;
		if (!Array.isArray(data)) {
			return [];
		}
		return data.map(modelOf).filter((m): m is ProviderModel => m !== undefined);
	},

	// The model list is public, so only the key-info endpoint tells whether the key works.
	async checkKey(call, signal): Promise<KeyCheck> {
		try {
			await getJson(call, '/key', signal);
			return { ok: true };
		} catch (error) {
			if (error instanceof ProviderHttpError) {
				return { ok: false, rejected: error.status === 401 || error.status === 403, message: error.message };
			}
			return { ok: false, rejected: false, message: error instanceof Error ? error.message : 'Request failed' };
		}
	},

	requestHeaders(turn) {
		// OpenRouter accepts at most 256 characters; a longer id is sent as a stable digest.
		const id = turn.conversationId;
		const session = id.length > 256 ? `acp-${createHash('sha256').update(id).digest('hex').slice(0, 32)}` : id;
		return { 'X-Title': 'ACP Hub', 'x-session-id': session };
	},

	prepareBody(body) {
		if (body.reasoning_effort === undefined || body.reasoning !== undefined) {
			return body;
		}
		const { reasoning_effort: effort, ...rest } = body;
		return { ...rest, reasoning: { effort } };
	},
};