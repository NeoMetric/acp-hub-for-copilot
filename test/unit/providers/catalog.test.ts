import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderAdapter, ProviderCall, ProviderModel } from '../../../src/core/provider';
import { modelsStateKey } from '../../../src/core/modelInfo';
import { settingKey } from '../../../src/core/settings';
import { ModelNames } from '../../../src/engine/models/modelNames';
import { ProviderCatalog } from '../../../src/engine/providers/catalog';
import { ProviderDirectory } from '../../../src/engine/providers/directory';
import { createFileStore, type FileStore } from '../../../src/engine/store/fileStore';

const ID = 'opencode-work';

const MODELS: ProviderModel[] = [
	{ id: 'glm-5.3', name: 'GLM 5.3', contextWindow: 200000, maxOutputTokens: 32000, toolCalling: true, imageInput: false, efforts: ['low', 'medium', 'high'], family: 'glm' },
	{ id: 'plain', name: 'Plain', toolCalling: false, imageInput: false, efforts: [] },
];

describe('provider directory and catalog', () => {
	let root: string;
	let store: FileStore;
	let config: Record<string, unknown>;
	let listModels: (call: ProviderCall, signal: AbortSignal) => Promise<ProviderModel[]>;
	let calls: ProviderCall[];
	let logs: string[];

	const adapter = (): ProviderAdapter => ({
		type: 'opencode-go',
		idPrefix: 'opencode',
		displayName: 'OpenCode Go',
		defaultBaseUrl: 'https://example.test/v1',
		listModels: (call, signal) => {
			calls.push(call);
			return listModels(call, signal);
		},
	});

	function build(timeoutMs?: number) {
		const directory = new ProviderDirectory({
			settings: { get: <T>(name: string) => config[name] as T | undefined },
			secrets: store.secrets,
			adapters: [adapter()],
			log: message => logs.push(message),
		});
		const catalog = new ProviderCatalog({ directory, state: store.state, names: new ModelNames(store.state), created: 1, log: message => logs.push(message), timeoutMs });
		return { directory, catalog };
	}

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-catalog-'));
		store = createFileStore(root);
		config = { providerAccounts: [{ id: ID, type: 'opencode-go', label: 'work', prefix: ID, aliases: [] }] };
		listModels = async () => MODELS;
		calls = [];
		logs = [];
		await store.secrets.set(ID, 'sk-secret');
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('publishes listed models as <id>/<model> with defaults for missing numbers', async () => {
		const wires = await build().catalog.modelsOf(ID);
		expect(wires[0]).toMatchObject({ id: 'opencode-work/glm-5.3', owned_by: ID, object: 'model', created: 1, acp: { name: 'GLM 5.3', maxInputTokens: 200000 - 32000, maxOutputTokens: 32000, defaultEffort: 'medium', detail: 'OpenCode Go · work', effortTitle: 'Thinking Effort' } });
		expect(wires[1].acp).toMatchObject({ maxInputTokens: 128000 - 16384, maxOutputTokens: 16384, efforts: [] });
		expect(wires[1].acp?.effortTitle).toBeUndefined();
	});

	it('publishes under the prefix and keeps the key as the account', async () => {
		config = { providerAccounts: [{ id: 'opencode-k1', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] }] };
		await store.secrets.set('opencode-k1', 'sk-secret');
		const wires = await build().catalog.modelsOf('opencode-k1');
		expect(wires[0]).toMatchObject({ id: 'opencode/glm-5.3', owned_by: 'opencode', acp: { account: 'opencode-k1', accountName: '' } });
	});

	it('applies the names chosen on the Models page', async () => {
		const { catalog } = build();
		await new ModelNames(store.state).setModel(ID, 'plain', 'Renamed', [{ value: 'plain', name: 'Plain' }]);
		const wires = await catalog.modelsOf(ID);
		expect(wires[1].acp?.name).toBe('Renamed');
	});

	it('saves the list under server.models.<id> and serves it while a refresh fails', async () => {
		const { catalog } = build();
		expect(await catalog.modelsOf(ID)).toHaveLength(2);
		expect(store.state.get<unknown[]>(modelsStateKey(ID))).toHaveLength(2);
		listModels = async () => { throw new Error('down sk-secret'); };
		expect(await catalog.modelsOf(ID)).toHaveLength(2);
		await catalog.refresh(ID);
		expect(logs.some(line => line.includes('sk-secret'))).toBe(false);
		expect(logs.some(line => line.includes('down ***'))).toBe(true);
		expect(catalog.savedOf(ID)).toHaveLength(2);
		await catalog.forget(ID);
		expect(catalog.savedOf(ID)).toEqual([]);
	});

	it('answers [] within the timeout when the list hangs and nothing is saved', async () => {
		listModels = () => new Promise(() => { });
		const started = Date.now();
		expect(await build(50).catalog.modelsOf(ID)).toEqual([]);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it('asks a provider once for a burst of lookups', async () => {
		const { catalog } = build();
		await Promise.all([catalog.refresh(ID), catalog.refresh(ID), catalog.refresh(ID)]);
		expect(calls).toHaveLength(1);
	});

	it('gives no call context without a key, and skips headers that fail validation', async () => {
		config = { providerAccounts: [{ id: ID, type: 'opencode-go', label: 'work', prefix: ID, aliases: [], headers: { 'X-Org': 'a' } }] };
		const { directory } = build();
		expect((await directory.callOf(ID))?.headers).toEqual({ 'X-Org': 'a' });
		expect((await directory.callOf(ID))?.baseUrl).toBe('https://example.test/v1');
		await store.secrets.delete(ID);
		expect(await directory.callOf(ID)).toBeUndefined();

		config = { providerAccounts: [{ id: ID, type: 'opencode-go', label: 'work', prefix: ID, aliases: [], headers: { Host: 'x' } }] };
		await store.secrets.set(ID, 'k');
		expect((await build().directory.callOf(ID))?.headers).toEqual({});
	});

	it('answers [] and logs when the key cannot be read', async () => {
		store.secrets.get = async () => { throw new Error('secrets.json is unreadable'); };
		expect(await build().catalog.modelsOf(ID)).toEqual([]);
		expect(logs.some(line => line.includes('unreadable'))).toBe(true);
	});

	it('reads the enabled switch live', () => {
		const { directory } = build();
		expect(directory.isEnabled(ID)).toBe(true);
		config[settingKey(ID, 'enabled')] = false;
		expect(directory.isEnabled(ID)).toBe(false);
		expect(directory.find(ID)?.displayName).toBe('OpenCode Go · work');
	});
});
