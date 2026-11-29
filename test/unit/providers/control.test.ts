import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrefixOwner } from '../../../src/core/accountNames';
import type { UsageReading } from '../../../src/core/adapter';
import { ProviderHttpError, type KeyCheck, type ProviderAdapter, type ProviderCall, type ProviderModel } from '../../../src/core/provider';
import { modelsStateKey } from '../../../src/core/modelInfo';
import { settingKey } from '../../../src/core/settings';
import { ModelNames } from '../../../src/engine/models/modelNames';
import { ProviderCatalog } from '../../../src/engine/providers/catalog';
import { METER_MIN_INTERVAL_MS, ProviderControl } from '../../../src/engine/providers/control';
import { ProviderDirectory } from '../../../src/engine/providers/directory';
import { createFileStore, type FileStore } from '../../../src/engine/store/fileStore';

const KEY = 'sk-secret-key';
const MODELS: ProviderModel[] = [{ id: 'm1', name: 'M1', toolCalling: true, imageInput: false, efforts: [] }];

describe('ProviderControl', () => {
	let root: string;
	let store: FileStore;
	let config: Record<string, unknown>;
	let agentOwners: PrefixOwner[];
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
			owners: () => [
				...agentOwners,
				...directory.list().map((provider): PrefixOwner => ({
					key: provider.id, kind: 'provider', group: provider.record.type, base: provider.adapter.idPrefix,
					name: provider.record.label, displayName: provider.displayName, prefix: provider.prefix, aliases: provider.aliases,
				})),
			],
			reservedBases: () => new Set(['claude', 'codex', 'opencode', 'openrouter']),
			log: message => logs.push(message),
			now: () => clock,
		});
		control.onChange(id => changes.push(id));
		return { control, directory };
	}

	/** The id of the only account; ids are random, so tests read it back. */
	const only = (control: ProviderControl): string => control.list()[0].id;
	const agentOwner = (prefix: string, aliases: string[] = []): PrefixOwner => ({
		key: prefix, kind: 'agent', group: 'claude', base: 'claude', name: '', displayName: 'Claude', prefix, aliases,
	});

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-control-'));
		store = createFileStore(root);
		config = {};
		agentOwners = [agentOwner('claude'), agentOwner('codex')];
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
		const id = only(control);
		expect(id).toMatch(/^opencode-[a-z0-9]{6}$/);
		expect(config.providerAccounts).toEqual([{ id, type: 'opencode-go', label: 'work', prefix: 'opencode-work', aliases: [] }]);
		expect(await store.secrets.get(id)).toBe(KEY);
		expect(config[settingKey(id, 'enabled')]).toBe(true);
		expect(control.modelCount(id)).toBeGreaterThan(0);
		expect(control.keyStatus(id)).toBe('ok');
		expect(changes).toContain(id);
	});

	it('adds a nameless default account under a random id with the bare prefix, once per type', async () => {
		const { control } = build();
		expect((await control.add('opencode-go', '', KEY)).ok).toBe(true);
		const id = only(control);
		expect(id).toMatch(/^opencode-[a-z0-9]{6}$/);
		expect(config.providerAccounts).toEqual([{ id, type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] }]);
		expect(await store.secrets.get(id)).toBe(KEY);
		expect(config[settingKey(id, 'enabled')]).toBe(true);
		const second = await control.add('opencode-go', '', 'sk-second');
		expect(second.ok).toBe(false);
		expect(second.message).toMatch(/already has a default account/);
	});

	it('refuses an add whose key the provider rejects, creating nothing', async () => {
		checkKey = async () => ({ ok: false, rejected: true, message: '401' });
		const { control } = build();
		const outcome = await control.add('opencode-go', 'work', KEY);
		expect(outcome.ok).toBe(false);
		expect(outcome.message).toMatch(/rejected/i);
		expect(config.providerAccounts).toBeUndefined();
		expect(control.list()).toEqual([]);
	});

	it('gives each account a random id and a prefix from its name, one name per type', async () => {
		const { control, directory } = build();
		expect((await control.add('opencode-go', 'Personal', KEY)).ok).toBe(true);
		expect((await control.add('opencode-go', 'Work', 'sk-work')).ok).toBe(true);
		expect(directory.list().map(provider => provider.prefix)).toEqual(['opencode-personal', 'opencode-work']);
		expect(new Set(directory.list().map(provider => provider.id)).size).toBe(2);
		expect((await control.add('opencode-go', 'personal', 'sk-again')).message).toMatch(/already has an account named/);
	});

	it('uses the connection settings of an existing account for an added one', async () => {
		const { control, directory } = build();
		await control.add('opencode-go', 'Work', KEY);
		const workId = only(control);
		await control.setBaseUrl(workId, 'https://custom.test/v1');
		await control.setHeaders(workId, { 'X-Team': 'work' });
		const calls: ProviderCall[] = [];
		listModels = async call => { calls.push(call); return MODELS; };
		expect((await control.add('opencode-go', 'Home', 'sk-home')).ok).toBe(true);
		expect(directory.find(workId)?.displayName).toBe('OpenCode Go · Work');
		expect(directory.list().find(provider => provider.prefix === 'opencode-home')).toMatchObject({ baseUrl: 'https://custom.test/v1', headers: { 'X-Team': 'work' } });
		expect(calls.every(call => call.baseUrl === 'https://custom.test/v1' && call.headers['X-Team'] === 'work')).toBe(true);
	});

	it('refuses a prefix an agent account holds, and runs one add of a type at a time', async () => {
		agentOwners.push(agentOwner('opencode'));
		const { control, directory } = build();
		expect((await control.add('opencode-go', '', KEY)).message).toMatch(/already used/);
		expect((await control.add('opencode-go', 'Work', KEY)).ok).toBe(true);
		expect(directory.list().map(provider => provider.prefix)).toEqual(['opencode-work']);
		agentOwners.pop();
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
		expect(control.list()).toEqual([]);
	});

	it('saves nothing when the usage of the new account cannot be read, and keeps the failure for the page', async () => {
		meterError = new Error('meters down');
		const { control } = build();
		const outcome = await control.add('opencode-go', 'work', KEY);
		expect(outcome.ok).toBe(false);
		expect(outcome.message).toMatch(/usage could not be read/);
		expect(config.providerAccounts).toBeUndefined();
		expect(control.list()).toEqual([]);
		expect(control.addProgress('opencode-go')).toMatchObject({ name: 'work', step: 'failed' });
		control.dismissAdd('opencode-go');
		expect(control.addProgress('opencode-go')).toBeUndefined();
	});

	it('refuses a name that collides with an agent, account or provider id', async () => {
		const { control } = build();
		await control.add('opencode-go', 'Personal', KEY);
		agentOwners.push(agentOwner('claude-x', ['opencode-work']));
		expect((await control.add('opencode-go', 'work', 'sk-work')).message).toMatch(/still reaches/);
		agentOwners.pop();
		expect((await control.add('opencode-go', 'work', 'sk-work')).ok).toBe(true);
		expect((await control.add('opencode-go', 'Work', 'sk-other')).message).toMatch(/already has an account named/);
	});

	it('renames an account: prefix and old-prefix alias change, key, setting and id stay, models refresh', async () => {
		const { control } = build();
		await control.add('opencode-go', '', KEY);
		const id = only(control);
		let lists = 0;
		listModels = async () => { lists++; return MODELS; };
		changes = [];
		expect(await control.rename(id, 'Work')).toEqual({ ok: true });
		expect(config.providerAccounts).toEqual([{ id, type: 'opencode-go', label: 'Work', prefix: 'opencode-work', aliases: ['opencode'] }]);
		expect(await store.secrets.get(id)).toBe(KEY);
		expect(config[settingKey(id, 'enabled')]).toBe(true);
		expect(lists).toBe(1);
		expect(changes).toContain(id);
		expect(await control.rename(id, '')).toEqual({ ok: true });
		expect(config.providerAccounts).toEqual([{ id, type: 'opencode-go', label: '', prefix: 'opencode', aliases: ['opencode-work'] }]);
	});

	it('refuses a rename to a prefix another account holds or still reaches, or to a name a type already has', async () => {
		const { control } = build();
		await control.add('opencode-go', 'Work', KEY);
		const workId = only(control);
		await control.add('opencode-go', 'Lab', 'sk-lab');
		const labId = control.list().find(provider => provider.id !== workId)!.id;
		await control.rename(workId, 'Home');
		const before = JSON.stringify(config.providerAccounts);
		const reached = await control.rename(labId, 'Work');
		expect(reached.ok).toBe(false);
		expect(reached.message).toMatch(/still reaches/);
		expect((await control.rename(labId, 'home')).message).toMatch(/already has an account named/);
		agentOwners.push(agentOwner('opencode-lab-2'));
		expect((await control.rename(labId, 'lab 2')).message).toMatch(/already used/);
		expect((await control.rename('missing', 'x')).ok).toBe(false);
		expect(JSON.stringify(config.providerAccounts)).toBe(before);
	});

	it('renames back without a refusal, and a case change keeps the prefix and adds no alias', async () => {
		const { control } = build();
		await control.add('opencode-go', 'Work', KEY);
		const id = only(control);
		expect((await control.rename(id, 'WORK')).ok).toBe(true);
		expect(control.list()[0]).toMatchObject({ prefix: 'opencode-work', aliases: [] });
		await control.rename(id, 'Home');
		expect((await control.rename(id, 'Work')).ok).toBe(true);
		expect(control.list()[0]).toMatchObject({ prefix: 'opencode-work', aliases: ['opencode-home'] });
	});

	it('removes an old prefix, and does nothing for one that is not there', async () => {
		const { control } = build();
		await control.add('opencode-go', 'Work', KEY);
		const id = only(control);
		await control.rename(id, 'Home');
		const written = config.providerAccounts;
		expect(await control.removeAlias(id, 'nope')).toEqual({ ok: true });
		expect(config.providerAccounts).toBe(written);
		expect(await control.removeAlias(id, 'opencode-work')).toEqual({ ok: true });
		expect(control.list()[0].aliases).toEqual([]);
		expect((await control.removeAlias('missing', 'x')).ok).toBe(false);
	});

	it('refuses a rename to the prefix of an add in progress, and fails the add when a prefix is taken meanwhile', async () => {
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		let gated = false;
		checkKey = async () => { if (gated) { await gate; } return { ok: true }; };
		const { control } = build();
		await control.add('opencode-go', 'Home', KEY);
		const homeId = only(control);
		gated = true;
		const adding = control.add('opencode-go', 'Work', 'sk-work');
		await new Promise(resolve => setTimeout(resolve, 10));
		expect((await control.rename(homeId, 'Work')).message).toMatch(/being added/);
		agentOwners.push(agentOwner('opencode-work'));
		release();
		const outcome = await adding;
		expect(outcome.ok).toBe(false);
		expect(outcome.message).toMatch(/already used/);
		expect(control.list().map(provider => provider.id)).toEqual([homeId]);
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
		const ID = only(control);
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
		const ID = only(control);
		expect(config.providerAccounts).toEqual([{ id: ID, type: 'opencode-go', label: 'work', prefix: 'opencode-work', aliases: [] }]);
		expect(await store.secrets.get(ID)).toBe(KEY);
	});

	it('does not save a replacement key for a provider removed during the check', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		const ID = only(control);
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
		const ID = only(control);
		await Promise.all([control.setBaseUrl(ID, 'https://other.test/v1'), control.setHeaders(ID, { 'X-Team': 'a' })]);
		expect((config.providerAccounts as unknown[])[0]).toMatchObject({ baseUrl: 'https://other.test/v1', headers: { 'X-Team': 'a' } });
	});

	it('removes record, key, saved models and enabled setting', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		const ID = only(control);
		await control.remove(ID);
		expect(config.providerAccounts).toEqual([]);
		expect(await store.secrets.get(ID)).toBeUndefined();
		expect(store.state.get(modelsStateKey(ID))).toBeUndefined();
		expect(config[settingKey(ID, 'enabled')]).toBeUndefined();
	});

	it('is not undone by a refresh that finishes after the removal', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		const ID = only(control);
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
		const ID = only(control);
		expect((await control.setBaseUrl(ID, 'ftp://x')).ok).toBe(false);
		expect((await control.setHeaders(ID, { Authorization: 'x' })).ok).toBe(false);
		expect((config.providerAccounts as unknown[])[0]).toEqual({ id: ID, type: 'opencode-go', label: 'work', prefix: 'opencode-work', aliases: [] });
		expect((await control.setBaseUrl(ID, 'https://other.test/v1')).ok).toBe(true);
		expect((await control.setHeaders(ID, { 'X-Team': 'a' })).ok).toBe(true);
		expect((config.providerAccounts as unknown[])[0]).toMatchObject({ baseUrl: 'https://other.test/v1', headers: { 'X-Team': 'a' } });
		await control.setBaseUrl(ID, '');
		expect((config.providerAccounts as Array<Record<string, unknown>>)[0]).not.toHaveProperty('baseUrl');
	});

	it('toggles enabled', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		const ID = only(control);
		await control.setEnabled(ID, false);
		expect(config[settingKey(ID, 'enabled')]).toBe(false);
	});

	it('reads meters at most once a minute after turns, always on force', async () => {
		const { control } = build();
		await control.add('opencode-go', 'work', KEY);
		const ID = only(control);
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
		const ID = only(control);
		meterError = new Error(`boom ${KEY}`);
		await control.refreshMeters(ID, true);
		expect(control.meters(ID).status).toBe('error');
		expect(JSON.stringify(control.meters(ID))).not.toContain(KEY);
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('reports a type without meters as unsupported', async () => {
		const { control } = build();
		await control.add('openrouter', 'main', 'k1');
		expect(control.meters(only(control)).status).toBe('unsupported');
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
