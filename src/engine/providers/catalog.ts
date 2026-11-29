import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT, defaultEffortOf, effortWiresOf, type ProviderModel } from '../../core/provider';
import { modelsStateKey, type ModelEntry } from '../../core/modelInfo';
import { EFFORT_TITLE, MODEL_VERSION } from '../../core/models';
import type { ModelInfoWire, ModelWire } from '../../hosts/http/wire';
import type { ModelNames } from '../models/modelNames';
import type { Log } from '../ports/host';
import type { StateStore } from '../ports/state';
import type { ConfiguredProvider, ProviderDirectory } from './directory';
import { redactKey } from './requestBody';

export const PROVIDER_LIST_TIMEOUT_MS = 10_000;

/**
 * The models of every key-based provider, saved in the shared store: a saved
 * list answers at once while a refresh runs behind it, and one lookup per
 * provider runs at a time, however many requests ask for it.
 */
export class ProviderCatalog {
	private readonly lookups = new Map<string, Promise<ModelEntry[]>>();

	constructor(private readonly deps: { directory: ProviderDirectory; state: StateStore; names: ModelNames; created: number; log: Log; timeoutMs?: number }) { }

	savedOf(id: string): ModelEntry[] {
		const saved = this.deps.state.get<unknown>(modelsStateKey(id));
		return Array.isArray(saved) ? saved.filter(isModelEntry) : [];
	}

	async modelsOf(id: string): Promise<ModelWire[]> {
		const saved = this.savedOf(id);
		if (saved.length > 0) {
			void this.refresh(id).catch(() => undefined);
			return this.wiresOf(id, saved);
		}
		return this.wiresOf(id, await this.refresh(id));
	}

	/** Asks the provider for its models now, joining a lookup already in flight, and saves a non-empty answer. */
	refresh(id: string): Promise<ModelEntry[]> {
		const running = this.lookups.get(id);
		if (running) {
			return running;
		}
		const lookup = this.lookup(id).finally(() => this.lookups.delete(id));
		this.lookups.set(id, lookup);
		return lookup;
	}

	async forget(id: string): Promise<void> {
		if (this.deps.state.get<unknown>(modelsStateKey(id)) !== undefined) {
			await this.deps.state.update(modelsStateKey(id), undefined);
		}
	}

	private async lookup(id: string): Promise<ModelEntry[]> {
		const { directory, state, log, timeoutMs = PROVIDER_LIST_TIMEOUT_MS } = this.deps;
		let key: string | undefined;
		try {
			const provider = directory.find(id);
			const call = provider ? await directory.callOf(id) : undefined;
			if (!provider || !call) {
				return [];
			}
			key = call.key;
			const models = await withinTimeout(provider.adapter.listModels(call, AbortSignal.timeout(timeoutMs)), timeoutMs);
			const entries = models.map(model => entryOf(provider, model));
			// A provider removed while the lookup ran must not get its list saved again.
			if (entries.length > 0 && directory.find(id)) {
				await state.update(modelsStateKey(id), entries);
			}
			return entries;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log(redactKey(`Could not read the models of ${id}: ${message}`, key), 'warn');
			return [];
		}
	}

	private wiresOf(id: string, entries: readonly ModelEntry[]): ModelWire[] {
		const provider = this.deps.directory.find(id);
		const prefix = provider?.prefix ?? id;
		return entries.map(entry => ({
			id: `${prefix}/${entry.value}`,
			object: 'model',
			created: this.deps.created,
			owned_by: prefix,
			acp: {
				...entry.info,
				name: this.deps.names.modelName(id, entry.value, entry.info.name),
				efforts: Array.isArray(entry.info.efforts) ? entry.info.efforts : [],
				account: id,
				accountName: provider?.record.label ?? '',
			},
		}));
	}
}

/** Gives up on an adapter that ignores its abort signal. */
function withinTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`The lookup took longer than ${timeoutMs} ms.`)), timeoutMs);
	});
	return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function entryOf(provider: ConfiguredProvider, model: ProviderModel): ModelEntry {
	const maxOutput = model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT;
	const window = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	const info: ModelInfoWire = {
		name: model.name,
		family: model.family ?? model.id,
		version: MODEL_VERSION,
		detail: provider.displayName,
		maxInputTokens: Math.max(0, window - maxOutput),
		maxOutputTokens: maxOutput,
		toolCalling: model.toolCalling,
		imageInput: model.imageInput,
		efforts: effortWiresOf(model.efforts),
	};
	if (model.efforts.length > 0) {
		info.defaultEffort = defaultEffortOf(model.efforts);
		info.effortTitle = EFFORT_TITLE;
	}
	return { value: model.id, info };
}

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
