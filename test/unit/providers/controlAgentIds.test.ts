import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderAdapter } from '../../../src/core/provider';
import { modelsStateKey } from '../../../src/core/modelInfo';
import { settingKey } from '../../../src/core/settings';
import { ModelNames } from '../../../src/engine/models/modelNames';
import { ProviderCatalog } from '../../../src/engine/providers/catalog';
import { ProviderControl } from '../../../src/engine/providers/control';
import { ProviderDirectory } from '../../../src/engine/providers/directory';
import { createFileStore, type FileStore } from '../../../src/engine/store/fileStore';

describe('ProviderControl leaves agent ids alone', () => {
	let root: string;
	let store: FileStore;
	let config: Record<string, unknown>;

	const adapter: ProviderAdapter = {
		type: 'opencode-go',
		idPrefix: 'opencode',
		displayName: 'OpenCode Go',
		defaultBaseUrl: 'https://example.test/v1',
		listModels: async () => [],
	};

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-agent-ids-'));
		store = createFileStore(root);
		config = { [settingKey('claude', 'enabled')]: true };
		await store.secrets.set('claude', 'agent-secret');
		await store.state.update(modelsStateKey('claude'), [{ id: 'claude/x' }]);
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function build(): ProviderControl {
		const directory = new ProviderDirectory({
			settings: { get: <T>(name: string) => config[name] as T | undefined },
			secrets: store.secrets,
			adapters: [adapter],
			log: () => undefined,
		});
		const catalog = new ProviderCatalog({ directory, state: store.state, names: new ModelNames(store.state), created: 1, log: () => undefined });
		return new ProviderControl({
			directory,
			catalog,
			secrets: store.secrets,
			state: store.state,
			writeConfig: async (key, value) => { config[key] = value; },
			takenIds: () => new Set(['claude']),
			log: () => undefined,
		});
	}

	it('does not remove an agent secret, saved models or setting', async () => {
		await build().remove('claude');
		expect(await store.secrets.get('claude')).toBe('agent-secret');
		expect(store.state.get(modelsStateKey('claude'))).toBeDefined();
		expect(config[settingKey('claude', 'enabled')]).toBe(true);
		expect(config.providerAccounts).toBeUndefined();
	});

	it('does not switch an agent off', async () => {
		await build().setEnabled('claude', false);
		expect(config[settingKey('claude', 'enabled')]).toBe(true);
	});
});
