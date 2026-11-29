import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UsageReading } from '../../../src/core/adapter';
import { ProviderHttpError, type KeyCheck, type ProviderAdapter, type ProviderCall, type ProviderModel } from '../../../src/core/provider';
import { modelsStateKey } from '../../../src/core/modelInfo';
import { settingKey } from '../../../src/core/settings';
import { ModelNames } from '../../../src/engine/models/modelNames';
import { ProviderCatalog } from '../../../src/engine/providers/catalog';
import { METER_MIN_INTERVAL_MS, ProviderControl } from '../../../src/engine/providers/control';
import { ProviderDirectory } from '../../../src/engine/providers/directory';
import { createFileStore, type FileStore } from '../../../src/engine/store/fileStore';

/** The first account of a type takes the bare id prefix, whatever its name. */
const ID = 'opencode';
const KEY = 'sk-secret-key';
const MODELS: ProviderModel[] = [{ id: 'm1', name: 'M1', toolCalling: true, imageInput: false, efforts: [] }];

describe('ProviderControl', () => {
	let root: string;
	let store: FileStore;
	let config: Record<string, unknown>;
	let taken: Set<string>;
	let clock: number;
	let checkKey: ((call: ProviderCall) => Promise<KeyCheck>) | undefined;
	let listModels: (call: ProviderCall) => Promise<ProviderModel[]>;
	let meterReads: number;
	let meterError: Error | undefined;
	let changes: string[];
	let logs: string[];

	const meterReading: UsageReading = { windows: [] };
	const opencode = (): ProviderAdapter => ({
		type: 'opencode-go',
		idPrefix: 'opencode',
		displayName: 'OpenCode Go',
		defaultBaseUrl: 'https://example.test/v1',
		keyPrefix: 'sk-',
		listModels: call => listModels(call),
		checkKey: checkKey ? call => checkKey!(call) : undefined,
		readMeters: async () => {
			meterReads++;
			if (meterError) {
				throw meterError;
			}
			return meterReading;
		},
	});
	const openrouter = (): ProviderAdapter => ({
		type: 'openrouter',
		idPrefix: 'openrouter',
		displayName: 'OpenRouter',
		defaultBaseUrl: 'https://example.test/or/v1',
		exampleModels: ['anthropic/claude-sonnet-5'],
		listModels: async () => MODELS,
	});

	function build() {
		const directory = new ProviderDirectory({
			settings: { get: <T>(name: string) => config[name] as T | undefined },
			secrets: store.secrets,
			adapters: [opencode(), openrouter()],
			log: message => logs.push(message),
		});
		const catalog = new ProviderCatalog({ directory, state: store.state, names: new ModelNames(store.state), created: 1, log: message => logs.push(message) });
		const control = new ProviderControl({
			directory,
			catalog,
			secrets: store.secrets,
			state: store.state,
			writeConfig: async (key, value) => { config[key] = value; },
			takenIds: () => taken,
			log: message => logs.push(message),
			now: () => clock,
		});
		control.onChange(id => changes.push(id));
		return { control, directory };
	}

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-control-'));
		store = createFileStore(root);
		config = {};
		taken = new Set(['claude', 'codex']);
		clock = 1_000_000;
		checkKey = undefined;
		listModels = async () => MODELS;
		meterReads = 0;
		meterError = undefined;
		changes = [];
		logs = [];
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('lists the example model names of a provider type', () => {
		const { control } = build();

		const [opencodeType, openrouterType] = control.types();
		expect('exampleModels' in opencodeType).toBe(false);
		expect(openrouterType.exampleModels).toEqual(['anthropic/claude-sonnet-5']);
	});

	it('adds a provider: record, key, enabled, models refreshed', async () => {
		const { control } = build();
		const outcome = await control.add('opencode-go', 'work', KEY);
		expect(outcome.ok).toBe(true);
		expect(config.providerAccounts).toEqual([{ id: ID, type: 'opencode-go', label: 'work', prefix: ID, aliases: [] }]);
		expect(await store.secrets.get(ID)).toBe(KEY);
		expect(config[settingKey(ID, 'enabled')]).toBe(true);
		expect(control.modelCount(ID)).toBeGreaterThan(0);
		expect(control.keyStatus(ID)).toBe('ok');
		expect(changes).toContain(ID);
	});

	it('refuses an add whose key the provider rejects, creating nothing', async () => {
		checkKey = async () => ({ ok: false, rejected: true, message: '401' });
		const { control } = build();
		const outcome = await control.add('opencode-go', 'work', KEY);
		expect(outcome.ok).toBe(false);
		expect(outcome.message).toMatch(/rejected/i);
		expect(config.providerAccounts).toBeUndefined();
		expect(await store.secrets.get(ID)).toBeUndefined();
	});

	it('gives the first account the bare id and later ones a named id, and needs a name on each', async () => {
		const { control, directory } = build();
		expect((await control.add('opencode-go', '', KEY)).ok).toBe(false);
		expect((await control.add('opencode-go', 'Personal', KEY)).ok).toBe(true);
		expect(config.providerAccounts).toEqual([{ id: 'opencode', type: 'opencode-go', label: 'Personal', prefix: 'opencode', aliases: [] }]);
		expect(await store.secrets.get('opencode')).toBe(KEY);
		expect(control.modelCount('opencode')).toBe(1);
		expect((await control.add('opencode-go', 'Work', 'sk-work')).ok).toBe(true);
		expect(directory.list().map(provider => provider.id)).toEqual(['opencode', 'opencode-work']);
		expect((await control.add('opencode-go', 'personal', 'sk-again')).message).toMatch(/already/);
	});

	it('preserves existing labelled providers and uses their connection settings for an added account', async () => {
		const { control, directory } = build();
		await control.add('opencode-go', 'Work', KEY);
		await control.setBaseUrl(ID, 'https://custom.test/v1');
		await control.setHeaders(ID, { 'X-Team': 'work' });
		const calls: ProviderCall[] = [];
		listModels = async call => { calls.push(call); return MODELS; };
		expect((await control.add('opencode-go', 'Home', 'sk-home')).ok).toBe(true);
		expect(directory.find(ID)?.displayName).toBe('OpenCode Go · Work');
		expect(directory.find('opencode-home')).toMatchObject({ baseUrl: 'https://custom.test/v1', headers: { 'X-Team': 'work' } });
		expect(calls.every(call => call.baseUrl === 'https://custom.test/v1' && call.headers['X-Team'] === 'work')).toBe(true);
		expect((await control.add('opencode-go', '', 'sk-default')).ok).toBe(false);
	});

	it('names the first account when an agent holds the bare id, and runs one add of a type at a time', async () => {
		taken.add('opencode');
		const { control, directory } = build();
		expect((await control.add('opencode-go', 'Work', KEY)).ok).toBe(true);
		expect(directory.list().map(provider => provider.id)).toEqual(['opencode-work']);
		taken.delete('opencode');
		const { control: other } = build();
		const outcomes = await Promise.all([other.add('opencode-go', 'Home', 'sk-home'), other.add('opencode-go', 'Lab', 'sk-lab')]);
		expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
		expect(outcomes.find(outcome => !outcome.ok)?.message).toMatch(/being added/);
	});

	it('treats a 401 or 403 from listing models as a rejection, and other failures as unreachable, saving nothing', async () => {
		listModels = async () => { throw new ProviderHttpError(403, 'no'); };
		const { control } = build();
		expect((await control.add('opencode-go', 'work', KEY)).message).toMatch(/rejected/);
		listModels = async () => { throw new ProviderHttpError(500, 'down'); };
		expect((await control.add('opencode-go', 'work', KEY)).message).toMatch(/could not be reached/);
		expect(config.providerAccounts).toBeUndefined();
		expect(await store.secrets.get(ID)).toBeUndefined();
	});

	it('saves nothing when the usage of the new account cannot be read, and keeps the failure for the page', async () => {
		meterError = new Error('meters down');
		const { control } = build();
		const outcome = await control.add('opencode-go', 'work', KEY);
		expect(outcome.ok).toBe(false);
		expect(outcome.message).toMatch(/usage could not be read/);
		expect(config.providerAccounts).toBeUndefined();
		expect(await store.secrets.get(ID)).toBeUndefined();
		expect(control.addProgress('opencode-go')).toMatchObject({ name: 'work', step: 'failed' });
		control.dismissAdd('opencode-go');
		expect(control.addProgress('opencode-go')).toBeUndefined();
	});

	it('refuses a name that collides with an agent, account or provider id', async () => {
		const { control } = build();
		await control.add('opencode-go', 'Personal', KEY);
		taken.add('opencode-work');
		expect((await control.add('opencode-go', 'work', 'sk-work')).message).toMatch(/already/);
		taken.delete('opencode-work');
		expect((await control.add('opencode-go', 'work', 'sk-work')).ok).toBe(true);
		expect((await control.add('opencode-go', 'Work', 'sk-other')).message).toMatch(/already/);
	});

	it('refuses an unknown type, a bad label, and a key with spaces', async () => {
		const { control } = build();
		expect((await control.add('nope', 'work', KEY)).ok).toBe(false);
		expect((await control.add('opencode-go', 'bad!', KEY)).ok).toBe(false);
		expect((await control.add('opencode-go', 'work', 'sk- a b')).ok).toBe(false);
		expect(config.providerAccounts).toBeUndefined();
	});

	it('keeps the old key when a replacement is rejected', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		checkKey = async () => ({ ok: false, rejected: true, message: 'bad' });
		const { control: second } = build();
		const outcome = await second.replaceKey(ID, 'sk-other');
		expect(outcome.ok).toBe(false);
		expect(await store.secrets.get(ID)).toBe(KEY);
		checkKey = async () => ({ ok: true });
		const { control: third } = build();
		expect((await third.replaceKey(ID, 'sk-new')).ok).toBe(true);
		expect(await store.secrets.get(ID)).toBe('sk-new');
	});

	it('lets only one of two concurrent adds of the same label succeed, keeping its key', async () => {
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		checkKey = async () => { await gate; return { ok: true }; };
		const { control } = build();
		const first = control.add('opencode-go', 'work', KEY);
		const second = control.add('opencode-go', 'work', 'sk-second');
		await new Promise(resolve => setTimeout(resolve, 10));
		release();
		const outcomes = await Promise.all([first, second]);
		expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
		expect(outcomes.find(outcome => !outcome.ok)?.message).toMatch(/already/);
		expect(config.providerAccounts).toEqual([{ id: ID, type: 'opencode-go', label: 'work', prefix: ID, aliases: [] }]);
		expect(await store.secrets.get(ID)).toBe(KEY);
	});

	it('does not save a replacement key for a provider removed during the check', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		checkKey = async () => { await gate; return { ok: true }; };
		const { control: other } = build();
		const replacing = other.replaceKey(ID, 'sk-new');
		await new Promise(resolve => setTimeout(resolve, 10));
		await other.remove(ID);
		release();
		expect((await replacing).ok).toBe(false);
		expect(await store.secrets.get(ID)).toBeUndefined();
	});

	it('keeps two overlapping edits of one provider', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		await Promise.all([control.setBaseUrl(ID, 'https://other.test/v1'), control.setHeaders(ID, { 'X-Team': 'a' })]);
		expect((config.providerAccounts as unknown[])[0]).toMatchObject({ baseUrl: 'https://other.test/v1', headers: { 'X-Team': 'a' } });
	});

	it('removes record, key, saved models and enabled setting', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		await control.remove(ID);
		expect(config.providerAccounts).toEqual([]);
		expect(await store.secrets.get(ID)).toBeUndefined();
		expect(store.state.get(modelsStateKey(ID))).toBeUndefined();
		expect(config[settingKey(ID, 'enabled')]).toBeUndefined();
	});

	it('is not undone by a refresh that finishes after the removal', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		let release!: () => void;
		listModels = () => new Promise(resolve => { release = () => resolve(MODELS); });
		const refreshing = control.refreshModels(ID);
		await new Promise(resolve => setTimeout(resolve, 10));
		await control.remove(ID);
		release();
		await refreshing;
		expect(store.state.get(modelsStateKey(ID))).toBeUndefined();
	});

	it('validates base URLs and headers before saving; empty base URL restores the default', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		expect((await control.setBaseUrl(ID, 'ftp://x')).ok).toBe(false);
		expect((await control.setHeaders(ID, { Authorization: 'x' })).ok).toBe(false);
		expect((config.providerAccounts as unknown[])[0]).toEqual({ id: ID, type: 'opencode-go', label: 'work', prefix: ID, aliases: [] });
		expect((await control.setBaseUrl(ID, 'https://other.test/v1')).ok).toBe(true);
		expect((await control.setHeaders(ID, { 'X-Team': 'a' })).ok).toBe(true);
		expect((config.providerAccounts as unknown[])[0]).toMatchObject({ baseUrl: 'https://other.test/v1', headers: { 'X-Team': 'a' } });
		await control.setBaseUrl(ID, '');
		expect((config.providerAccounts as Array<Record<string, unknown>>)[0]).not.toHaveProperty('baseUrl');
	});

	it('toggles enabled', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		await control.setEnabled(ID, false);
		expect(config[settingKey(ID, 'enabled')]).toBe(false);
	});

	it('reads meters at most once a minute after turns, always on force', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		// Adding read the meters already, so the next turn reads them only a minute later.
		meterReads = 0;
		clock += METER_MIN_INTERVAL_MS;
		control.afterTurn(ID);
		await new Promise(resolve => setTimeout(resolve, 10));
		clock += METER_MIN_INTERVAL_MS - 1;
		control.afterTurn(ID);
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(meterReads).toBe(1);
		expect(control.meters(ID).status).toBe('ok');
		await control.refreshMeters(ID, true);
		expect(meterReads).toBe(2);
		clock += METER_MIN_INTERVAL_MS;
		control.afterTurn(ID);
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(meterReads).toBe(3);
	});

	it('reports a failed meter read as an error', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		meterError = new Error(`boom ${KEY}`);
		await control.refreshMeters(ID, true);
		expect(control.meters(ID).status).toBe('error');
		expect(JSON.stringify(control.meters(ID))).not.toContain(KEY);
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('reports a type without meters as unsupported', async () => {
		const { control } = build();
		await control.add('openrouter', 'main', 'k1');
		expect(control.meters('openrouter').status).toBe('unsupported');
	});

	it('never puts the key in an outcome message', async () => {
		checkKey = async () => ({ ok: false, rejected: true, message: `bad key ${KEY}` });
		const { control } = build();
		expect((await control.add('opencode-go', 'work', KEY)).message).not.toContain(KEY);
		checkKey = async () => ({ ok: false, rejected: false, message: `offline ${KEY}` });
		const { control: other } = build();
		const outcome = await other.add('opencode-go', 'work', KEY);
		expect(outcome.message).not.toContain(KEY);
		expect(logs.join('\n')).not.toContain(KEY);
	});
});
