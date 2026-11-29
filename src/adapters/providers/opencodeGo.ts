import type { UsageReading, UsageWindow } from '../../core/adapter';
import { ProviderHttpError, layerHeaders, type ProviderAdapter, type ProviderCall, type ProviderModel, type ProviderTypeEntry } from '../../core/provider';

type Json = Record<string, unknown>;

function recordOf(value: unknown): Json | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined;
}

function numberOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' && value !== '' ? value : undefined;
}

function messageOf(body: unknown): string | undefined {
	const error = recordOf(recordOf(body)?.error);
	return stringOf(error?.message) ?? stringOf(recordOf(body)?.message);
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
	const type = entry.type;
	if (type !== undefined && type !== 'chat') {
		return undefined;
	}
	const limit = recordOf(entry.limit);
	const capabilities = recordOf(entry.capabilities);
	const tools = recordOf(capabilities?.tools);
	const effort = recordOf(capabilities?.reasoning)?.effort;
	const input = recordOf(entry.modalities)?.input;
	return {
		id,
		name: stringOf(entry.name) ?? id,
		contextWindow: numberOf(limit?.context),
		maxOutputTokens: numberOf(limit?.output),
		// A listing without capabilities is assumed to carry tools: Go is built for coding agents.
		toolCalling: capabilities === undefined ? true : tools?.supported === true,
		imageInput: Array.isArray(input) && input.some(m => typeof m === 'string' && m.startsWith('image/')),
		efforts: Array.isArray(effort) ? effort.filter((e): e is string => typeof e === 'string' && e !== '') : [],
		family: stringOf(entry.family),
	};
}

function windowOf(label: string, meter: unknown): UsageWindow | undefined {
	const record = recordOf(meter);
	if (!record) {
		return undefined;
	}
	const percent = record.status === 'rate-limited' ? 100 : numberOf(record.percent);
	if (percent === undefined) {
		return undefined;
	}
	const resetsAt = stringOf(record.resetsAt);
	const date = resetsAt ? new Date(resetsAt) : undefined;
	return {
		label,
		usedPercent: percent,
		...(date && !Number.isNaN(date.getTime()) ? { resets: date.toLocaleString() } : {}),
	};
}

export const openCodeGoBehaviour: Omit<ProviderAdapter, keyof ProviderTypeEntry> = {
	async listModels(call, signal) {
		const data = recordOf(await getJson(call, '/models', signal))?.data;
		if (!Array.isArray(data)) {
			return [];
		}
		return data.map(modelOf).filter((m): m is ProviderModel => m !== undefined);
	},

	requestHeaders(turn) {
		return { 'x-opencode-session': turn.conversationId };
	},

	async readMeters(call, signal): Promise<UsageReading | undefined> {
		const body = recordOf(await getJson(call, '/usage', signal));
		const usage = recordOf(body?.usage) ?? body;
		if (!usage) {
			return undefined;
		}
		const windows = [
			windowOf('5-hour', usage.rolling),
			windowOf('Weekly', usage.weekly),
			windowOf('Monthly', usage.monthly),
		].filter((w): w is UsageWindow => w !== undefined);
		return { windows };
	},

	mapError(status, body) {
		const error = recordOf(recordOf(body)?.error);
		if (status === 403 && error?.type === 'EntitlementError') {
			return {
				status,
				message: stringOf(error.message) ?? 'OpenCode Go subscription required.',
				type: 'invalid_request_error',
				code: 'entitlement',
			};
		}
		return undefined;
	},
};
