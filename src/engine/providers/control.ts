import { validateApiKey } from '../../core/auth';
import { ProviderHttpError, type KeyCheck, type ProviderAdapter, type ProviderCall, type ProviderTypeEntry } from '../../core/provider';
import { PROVIDERS_KEY, providerIdOf, validateBaseUrl, validateHeaders, validateProviderLabel, type ProviderRecord } from '../../core/providerRecords';
import { settingKey } from '../../core/settings';
import type { UsageReading } from '../../core/adapter';
import type { UsageState } from '../chat/usage';
import type { ConfigValue } from '../control/ControlService';
import type { Log } from '../ports/host';
import type { SecretStore, StateStore } from '../ports/state';
import type { ProviderCatalog } from './catalog';
import type { ConfiguredProvider, ProviderDirectory } from './directory';
import { redactKey } from './requestBody';

export type KeyStatus = 'ok' | 'rejected' | 'unchecked' | 'checking';

export interface ProviderOutcome {
	readonly ok: boolean;
	readonly message?: string;
}

/** How far adding an account of a provider type got. */
export interface ProviderAddProgress {
	readonly name: string;
	/** `key` checks the key, `usage` reads the meters, `failed` ended without adding it. */
	readonly step: 'key' | 'usage' | 'failed';
	readonly message?: string;
}

/** Meters read after a turn are at most this far apart. */
export const METER_MIN_INTERVAL_MS = 60_000;

const DEFAULT_TIMEOUT_MS = 10_000;

/** What the dashboard does with key-based providers: add, remove, switch, change the key, base URL and headers, and read models and meters. */
export class ProviderControl {
	private readonly statuses = new Map<string, KeyStatus>();
	private readonly meterStates = new Map<string, UsageState>();
	private readonly meterReads = new Map<string, Promise<void>>();
	private readonly lastMeterRead = new Map<string, number>();
	private readonly listeners = new Set<(id: string) => void>();
	/** The account each type is adding now, or the failure its last attempt left; by type. */
	private readonly adding = new Map<string, { name: string; step: ProviderAddProgress['step']; message?: string }>();
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly deps: {
		directory: ProviderDirectory;
		catalog: ProviderCatalog;
		secrets: SecretStore;
		state: StateStore;
		writeConfig(key: string, value: ConfigValue): Promise<void>;
		takenIds(): ReadonlySet<string>;
		log: Log;
		/** Where finished turns leave their cache figures; the same store the agent cards read. */
		usage?: { get(agentId: string): UsageState };
		now?: () => number;
		timeoutMs?: number;
	}) { }

	types(): ProviderTypeEntry[] {
		return this.deps.directory.adapterList().map(({ type, idPrefix, displayName, defaultBaseUrl, keyPrefix, keyHelpUrl, exampleModels }) => ({
			type, idPrefix, displayName, defaultBaseUrl,
			...(keyPrefix === undefined ? {} : { keyPrefix }),
			...(keyHelpUrl === undefined ? {} : { keyHelpUrl }),
			...(exampleModels === undefined ? {} : { exampleModels: [...exampleModels] }),
		}));
	}

	list(): ConfiguredProvider[] {
		return this.deps.directory.list();
	}

	isEnabled(id: string): boolean {
		return this.deps.directory.isEnabled(id);
	}

	/** Whether a key is saved; the key itself never leaves the secret store. */
	async hasKey(id: string): Promise<boolean> {
		return (await this.deps.directory.keyOf(id)) !== undefined;
	}

	keyStatus(id: string): KeyStatus {
		return this.statuses.get(id) ?? 'unchecked';
	}

	modelCount(id: string): number {
		return this.deps.catalog.savedOf(id).length;
	}

	/** The meters the provider reports, with the cache figures its turns measured. */
	meters(id: string): UsageState {
		const provider = this.deps.directory.find(id);
		const own: UsageState = provider && !provider.adapter.readMeters
			? { status: 'unsupported', extraWindows: [] }
			: this.meterStates.get(id) ?? { status: 'idle', extraWindows: [] };
		const turns = this.deps.usage?.get(id);
		if (!turns) {
			return own;
		}
		return {
			...own,
			extraWindows: [...own.extraWindows, ...turns.extraWindows],
			...(turns.lastModelCall ? { lastModelCall: turns.lastModelCall } : {}),
			...(turns.cacheMisses ? { cacheMisses: turns.cacheMisses } : {}),
		};
	}

	/** How far adding an account of the type got, while it runs or after it failed. */
	addProgress(type: string): ProviderAddProgress | undefined {
		return this.adding.get(type);
	}

	/** Forgets the failure the last add of the type left; a running add finishes on its own. */
	dismissAdd(type: string): void {
		if (this.adding.get(type)?.step === 'failed' && this.adding.delete(type)) {
			this.changed(type);
		}
	}

	/**
	 * Adds an account: the key must be accepted and, for a type with meters, its usage read
	 * before anything is saved. The first account of a type takes the bare id prefix, so its
	 * models are `<prefix>/<model>`; later ones are `<prefix>-<name>`.
	 */
	async add(type: string, label: string, key: string): Promise<ProviderOutcome> {
		const { directory } = this.deps;
		const adapter = directory.adapterOf(type);
		if (!adapter) {
			return { ok: false, message: 'This provider type is not known.' };
		}
		if (this.adding.get(type) && this.adding.get(type)!.step !== 'failed') {
			return { ok: false, message: `An account of ${adapter.displayName} is being added already.` };
		}
		const name = label.trim();
		const idOf = (): string => {
			const taken = new Set([...this.deps.takenIds(), ...directory.list().map(provider => provider.id)]);
			return taken.has(adapter.idPrefix) ? providerIdOf(adapter.idPrefix, name) : adapter.idPrefix;
		};
		const nameProblem = (): string | undefined => {
			const existing = directory.list();
			const taken = new Set([...this.deps.takenIds(), ...existing.map(provider => provider.id)]);
			const problem = validateProviderLabel(name, taken.has(adapter.idPrefix) ? taken : new Set(), adapter.idPrefix);
			if (problem) {
				return problem.replace('The label', 'The name');
			}
			const same = existing.filter(provider => provider.adapter.type === type)
				.some(provider => (provider.record.label.trim() || 'Default').toLowerCase() === name.toLowerCase());
			return same ? 'An account with this name already exists.' : undefined;
		};
		const problem = nameProblem();
		if (problem) {
			return { ok: false, message: problem };
		}
		const secret = key.trim();
		const keyProblem = validateApiKey(secret, adapter.keyPrefix);
		if (keyProblem?.severity === 'error') {
			return { ok: false, message: redactKey(keyProblem.message, secret) };
		}
		const progress = { name, step: 'key' as ProviderAddProgress['step'] };
		this.adding.set(type, progress);
		this.changed(type);
		const fail = (message: string): ProviderOutcome => {
			const text = redactKey(message, secret);
			if (this.adding.get(type) === progress) {
				this.adding.set(type, { name, step: 'failed', message: text });
				this.changed(type);
			}
			return { ok: false, message: text };
		};
		const connection = directory.list().find(provider => provider.adapter.type === type);
		const baseUrl = connection?.baseUrl ?? adapter.defaultBaseUrl;
		const headers = connection?.headers ?? {};
		const call: ProviderCall = { baseUrl, key: secret, headers, fetch: directory.fetch };
		const check = await this.check(adapter, call);
		if (!check.ok) {
			return fail(check.rejected
				? `The provider rejected the key: ${check.message}`
				: `${adapter.displayName} could not be reached to check the key: ${check.message}`);
		}
		let reading: UsageReading | undefined;
		if (adapter.readMeters) {
			progress.step = 'usage';
			this.changed(type);
			const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			try {
				reading = await withinTimeout(adapter.readMeters(call, AbortSignal.timeout(timeoutMs)), timeoutMs);
			} catch (error) {
				return fail(`The usage could not be read: ${messageOf(error)}`);
			}
		}
		const saved = await this.locked(async (): Promise<{ id: string } | ProviderOutcome> => {
			// The checks ran outside the lock, so the name may have been taken meanwhile.
			const late = nameProblem();
			if (late) {
				return fail(late);
			}
			const id = idOf();
			const record: ProviderRecord = {
				id, type: adapter.type, label: name, prefix: id, aliases: [],
				...(baseUrl !== adapter.defaultBaseUrl ? { baseUrl } : {}),
				...(Object.keys(headers).length ? { headers: { ...headers } } : {}),
			};
			await this.deps.secrets.set(id, secret);
			try {
				await this.writeRecords([...directory.list().map(provider => provider.record), record]);
				await this.deps.writeConfig(settingKey(id, 'enabled'), true);
			} catch (error) {
				await this.deps.secrets.delete(id);
				return fail(`Could not save the account: ${messageOf(error)}`);
			}
			this.statuses.set(id, 'ok');
			if (adapter.readMeters) {
				this.lastMeterRead.set(id, this.now());
				this.meterStates.set(id, reading
					? { status: 'ok', reading, extraWindows: [], fetchedAt: this.now() }
					: { status: 'unavailable', extraWindows: [] });
			}
			return { id };
		});
		if (!('id' in saved)) {
			return saved;
		}
		const { id } = saved;
		if (this.adding.get(type) === progress) {
			this.adding.delete(type);
		}
		await this.deps.catalog.refresh(id);
		this.changed(id);
		this.changed(type);
		return keyProblem ? { ok: true, message: redactKey(keyProblem.message, secret) } : { ok: true };
	}

	remove(id: string): Promise<void> {
		return this.locked(() => this.removeNow(id));
	}

	private async removeNow(id: string): Promise<void> {
		const { directory, catalog, secrets, writeConfig } = this.deps;
		if (!directory.find(id)) {
			return;
		}
		// The record goes first so a lookup still running finds no provider and saves nothing.
		await this.writeRecords(directory.list().map(provider => provider.record).filter(record => record.id !== id));
		await secrets.delete(id);
		await catalog.forget(id);
		await writeConfig(settingKey(id, 'enabled'), undefined);
		this.statuses.delete(id);
		this.meterStates.delete(id);
		this.lastMeterRead.delete(id);
		this.changed(id);
	}

	setEnabled(id: string, enabled: boolean): Promise<void> {
		return this.locked(async () => {
			if (!this.deps.directory.find(id)) {
				return;
			}
			await this.deps.writeConfig(settingKey(id, 'enabled'), enabled);
			this.changed(id);
		});
	}

	async replaceKey(id: string, key: string): Promise<ProviderOutcome> {
		const provider = this.deps.directory.find(id);
		if (!provider) {
			return { ok: false, message: 'This provider is not configured.' };
		}
		const secret = key.trim();
		const keyProblem = validateApiKey(secret, provider.adapter.keyPrefix);
		if (keyProblem?.severity === 'error') {
			return { ok: false, message: redactKey(keyProblem.message, secret) };
		}
		const previous = this.keyStatus(id);
		this.setStatus(id, 'checking');
		const check = await this.check(provider.adapter, { baseUrl: provider.baseUrl, key: secret, headers: provider.headers, fetch: this.deps.directory.fetch });
		if (!check.ok && check.rejected) {
			if (this.deps.directory.find(id)) {
				this.setStatus(id, previous);
			}
			return { ok: false, message: redactKey(`The provider rejected the key: ${check.message}. The old key is kept.`, secret) };
		}
		const gone = await this.locked(async () => {
			// The provider may have been removed during the check; its key must not come back.
			if (!this.deps.directory.find(id)) {
				return true;
			}
			await this.deps.secrets.set(id, secret);
			return false;
		});
		if (gone) {
			return { ok: false, message: 'This provider was removed.' };
		}
		this.setStatus(id, check.ok ? 'ok' : 'unchecked');
		const warnings = [keyProblem?.message, check.ok ? undefined : `The key was saved, but the provider could not be reached to check it: ${check.message}`];
		const message = warnings.filter(Boolean).join(' ');
		return message ? { ok: true, message: redactKey(message, secret) } : { ok: true };
	}

	async setBaseUrl(id: string, baseUrl: string): Promise<ProviderOutcome> {
		const value = baseUrl.trim();
		const problem = value === '' ? undefined : validateBaseUrl(value);
		if (problem) {
			return { ok: false, message: problem };
		}
		return this.edit(id, record => {
			if (value === '') {
				delete record.baseUrl;
			} else {
				record.baseUrl = value;
			}
		});
	}

	async setHeaders(id: string, headers: Record<string, string>): Promise<ProviderOutcome> {
		const problem = validateHeaders(headers);
		if (problem) {
			return { ok: false, message: problem };
		}
		return this.edit(id, record => {
			if (Object.keys(headers).length === 0) {
				delete record.headers;
			} else {
				record.headers = { ...headers };
			}
		});
	}

	async refreshModels(id: string): Promise<ProviderOutcome> {
		if (!this.deps.directory.find(id)) {
			return { ok: false, message: 'This provider is not configured.' };
		}
		const entries = await this.deps.catalog.refresh(id);
		this.changed(id);
		return entries.length > 0 ? { ok: true } : { ok: false, message: 'The provider returned no models; see the log for why.' };
	}

	async refreshMeters(id: string, force: boolean): Promise<void> {
		const provider = this.deps.directory.find(id);
		const readMeters = provider?.adapter.readMeters?.bind(provider.adapter);
		if (!provider || !readMeters) {
			return;
		}
		const running = this.meterReads.get(id);
		if (running) {
			return running;
		}
		const now = this.now();
		const last = this.lastMeterRead.get(id);
		if (!force && last !== undefined && now - last < METER_MIN_INTERVAL_MS) {
			return;
		}
		this.lastMeterRead.set(id, now);
		const read = this.readMeters(id, readMeters).finally(() => this.meterReads.delete(id));
		this.meterReads.set(id, read);
		return read;
	}

	afterTurn(id: string): void {
		this.refreshMeters(id, false).catch(error => this.deps.log(`Could not read the meters of ${id}: ${messageOf(error)}`, 'warn'));
	}

	onChange(listener: (id: string) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private async readMeters(id: string, readMeters: NonNullable<ProviderAdapter['readMeters']>): Promise<void> {
		const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const call = await this.deps.directory.callOf(id);
		if (!call) {
			return;
		}
		this.setMeters(id, { status: 'loading' });
		try {
			const reading = await withinTimeout(readMeters(call, AbortSignal.timeout(timeoutMs)), timeoutMs);
			this.setMeters(id, reading
				? { status: 'ok', reading, error: undefined, fetchedAt: this.now() }
				: { status: 'unavailable', error: undefined });
		} catch (error) {
			const message = redactKey(messageOf(error), call.key);
			this.deps.log(`Could not read the meters of ${id}: ${message}`, 'warn');
			this.setMeters(id, { status: 'error', error: message });
		}
	}

	private async check(adapter: ProviderAdapter, call: ProviderCall): Promise<KeyCheck> {
		const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		try {
			const signal = AbortSignal.timeout(timeoutMs);
			const work = adapter.checkKey
				? adapter.checkKey(call, signal)
				: adapter.listModels(call, signal).then((): KeyCheck => ({ ok: true }));
			const result = await withinTimeout(work, timeoutMs);
			return result.ok ? result : { ...result, message: redactKey(result.message, call.key) };
		} catch (error) {
			const rejected = error instanceof ProviderHttpError && (error.status === 401 || error.status === 403);
			return { ok: false, rejected, message: redactKey(messageOf(error), call.key) };
		}
	}

	private edit(id: string, change: (record: ProviderRecord) => void): Promise<ProviderOutcome> {
		return this.locked(async () => {
			const records = this.deps.directory.list().map(provider => provider.record);
			const record = records.find(candidate => candidate.id === id);
			if (!record) {
				return { ok: false, message: 'This provider is not configured.' };
			}
			change(record);
			await this.writeRecords(records);
			this.changed(id);
			return { ok: true };
		});
	}

	/** Runs one change at a time, so two of them never read the records and then each write over the other. */
	private locked<T>(work: () => Promise<T>): Promise<T> {
		const run = this.chain.then(work, work);
		this.chain = run.catch(() => undefined);
		return run;
	}

	private writeRecords(records: ProviderRecord[]): Promise<void> {
		return this.deps.writeConfig(PROVIDERS_KEY, records);
	}

	private setStatus(id: string, status: KeyStatus): void {
		this.statuses.set(id, status);
		this.changed(id);
	}

	private setMeters(id: string, change: Partial<UsageState> & Pick<UsageState, 'status'>): void {
		this.meterStates.set(id, { extraWindows: [], ...this.meterStates.get(id), ...change });
		this.changed(id);
	}

	private changed(id: string): void {
		for (const listener of [...this.listeners]) {
			listener(id);
		}
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Gives up on an adapter that ignores its abort signal. */
function withinTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`The request took longer than ${timeoutMs} ms.`)), timeoutMs);
	});
	return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
