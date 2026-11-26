import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ProviderDeps {
	agentId: string;
	vendor: string;
	body?: unknown;
	isOffered?: () => boolean | undefined;
}

const mocks = vi.hoisted(() => ({
	registered: [] as string[],
	providers: [] as ProviderDeps[],
	refreshed: [] as string[],
	relayListeners: new Set<(state: unknown) => void>(),
	info: [] as unknown[][],
}));

vi.mock('vscode', () => {
	const disposable = () => ({ dispose() { } });
	const output = () => ({ info() { }, warn() { }, error() { }, debug() { }, show() { }, dispose() { } });
	return {
		ExtensionMode: { Production: 1, Development: 2, Test: 3 },
		lm: {
			registerLanguageModelChatProvider: (vendor: string) => {
				mocks.registered.push(vendor);
				return disposable();
			},
			selectChatModels: async () => [],
		},
		window: {
			createOutputChannel: output,
			registerWebviewViewProvider: disposable,
			showQuickPick: async () => undefined,
			showWarningMessage: async () => undefined,
			showInformationMessage: async (...args: unknown[]) => {
				mocks.info.push(args);
				return undefined;
			},
		},
		commands: { registerCommand: disposable, executeCommand: async () => undefined },
		workspace: {
			workspaceFolders: undefined,
			getConfiguration: () => ({ get: <T>(_key: string, fallback?: T) => fallback }),
		},
		env: { openExternal: async () => true, clipboard: { writeText: async () => undefined } },
		Uri: {
			parse: (value: string) => ({ path: value }),
			joinPath: (base: { fsPath: string }, ...rest: string[]) => ({ path: path.join(base.fsPath, ...rest) }),
		},
	};
});
vi.mock('../../../src/hosts/vscode/serverLink', () => ({
	ServerLink: class {
		get state() { return undefined; }
		ensure() { return Promise.resolve({ kind: 'unavailable', reason: 'it is stopped' }); }
		onDidChange() { return () => undefined; }
		dispose() { return Promise.resolve(); }
	},
}));
vi.mock('../../../src/hosts/vscode/serverProvider', () => ({
	ServerProvider: class {
		constructor(private readonly deps: ProviderDeps) { mocks.providers.push(deps); }
		publishModels() { return Promise.resolve(); }
		refresh() { mocks.refreshed.push(this.deps.agentId); }
		dispose() { }
	},
}));
vi.mock('../../../src/sidebar/relay', () => ({
	SidebarRelay: class {
		send() { }
		onState(listener: (state: unknown) => void) {
			mocks.relayListeners.add(listener);
			return () => { mocks.relayListeners.delete(listener); };
		}
		dispose() { }
	},
}));
vi.mock('../../../src/core/secretsMigration', () => ({ migrateSecretsOnce: () => Promise.resolve(true) }));
vi.mock('../../../src/sidebar/host', () => ({ SidebarHost: class { } }));

import { activate } from '../../../src/extension';
import { providerBodyOf } from '../../../src/hosts/vscode/requestMapping';

let root = '';
let extensionDir = '';

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-providers-'));
	extensionDir = path.join(root, 'extension');
	fs.mkdirSync(extensionDir, { recursive: true });
	fs.writeFileSync(path.join(extensionDir, 'package.json'), `${JSON.stringify({ name: 'acp-hub', contributes: { languageModelChatProviders: [] } }, null, '\t')}\n`);
	process.env.ACP_HUB_HOME = root;
	mocks.registered.length = 0;
	mocks.providers.length = 0;
	mocks.refreshed.length = 0;
	mocks.relayListeners.clear();
	mocks.info.length = 0;
});

afterEach(async () => {
	delete process.env.ACP_HUB_HOME;
	await new Promise(resolve => setTimeout(resolve, 50));
	fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function activateOnce(extensionMode = 2): void {
	activate({
		extensionMode,
		subscriptions: [],
		globalStorageUri: { fsPath: path.join(root, 'global-storage') },
		extensionUri: { fsPath: extensionDir },
		extension: { packageJSON: { version: '1' } },
		globalState: { get: () => undefined, update: async () => undefined, keys: () => [] },
		secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
	} as never);
}

const provider = (overrides: Record<string, unknown> = {}) => ({
	id: 'opencode-work', displayName: 'OpenCode Go · Work', vendor: 'OpenCode Go · Work', enabled: true, hasKey: true, ...overrides,
});
const draw = (...providers: unknown[]): void => {
	for (const listener of mocks.relayListeners) {
		listener({ agents: [{ id: 'claude', displayName: 'Claude Agent', vendor: 'Claude Agent', install: 'installed', enabled: true }], providers });
	}
};

describe('providers from the relayed state', () => {
	it('registers one picker group per provider, once, with a body of its own', () => {
		activateOnce();

		draw(provider());
		draw(provider());

		expect(mocks.registered.filter(vendor => vendor === 'OpenCode Go · Work')).toHaveLength(1);
		const deps = mocks.providers.find(entry => entry.agentId === 'opencode-work');
		expect(deps?.vendor).toBe('OpenCode Go · Work');
		expect(deps?.body).toBe(providerBodyOf);
		expect(deps?.isOffered?.()).toBe(true);
	});

	it('does not register a provider that is off or has no key, and stops offering one that went', () => {
		activateOnce();

		draw(provider({ id: 'opencode-off', vendor: 'OpenCode Go · Off', enabled: false }), provider({ id: 'opencode-bare', vendor: 'OpenCode Go · Bare', hasKey: false }));
		expect(mocks.registered).not.toContain('OpenCode Go · Off');
		expect(mocks.registered).not.toContain('OpenCode Go · Bare');

		draw(provider());
		const deps = mocks.providers.find(entry => entry.agentId === 'opencode-work');
		draw();
		expect(deps?.isOffered?.()).toBe(false);
		expect(mocks.refreshed).toContain('opencode-work');
	});

	it('lists a provider in the manifest groups of an installed extension', async () => {
		activateOnce(1);
		draw(provider());
		await new Promise(resolve => setTimeout(resolve, 10));

		const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'));
		expect(manifest.contributes.languageModelChatProviders.map((entry: { vendor: string }) => entry.vendor)).toContain('OpenCode Go · Work');
		expect(mocks.info).toHaveLength(1);

		draw();
		const after = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'));
		expect(after.contributes.languageModelChatProviders.map((entry: { vendor: string }) => entry.vendor)).not.toContain('OpenCode Go · Work');
	});
});
