import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import packageJson from '../../package.json';
import { REGISTRY } from '../../src/core/registry';
import { agentsRoot } from '../../src/engine/store/paths';

/** What the window handed the link to the server, as the test reads it back. */
interface LinkDeps {
	root: string;
	detached?: boolean;
	autoStart?: boolean;
	idleMinutes?: number;
	serverScript: string;
	extensionDir: string;
	promptsDir?: string;
	log: (message: string, level?: string) => void;
	serverLog: (message: string, level?: string) => void;
}

/** What a provider was built with. */
interface ProviderDeps {
	agentId: string;
	vendor: string;
	link: unknown;
	state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): Promise<void> };
	log: (message: string, level?: string) => void;
	windowFolder(): string;
	isOffered?: () => boolean | undefined;
}

/** What the sidebar's relay was built with. */
interface RelayDeps {
	link: unknown;
	openExternal(url: string): Promise<void>;
	copyToClipboard(text: string): Promise<void>;
	confirmUninstall(displayName: string): Promise<boolean>;
	log: (message: string, level?: string) => void;
}

const mocks = vi.hoisted(() => ({
	/** The settings the window reports, as `getConfiguration('acpHub')` answers them. */
	config: {} as Record<string, unknown>,
	/** The folders the window has open, as `workspace.workspaceFolders` answers them. */
	folders: undefined as undefined | Array<{ uri: { fsPath: string } }>,
	/** A vendor whose registration the workbench refuses. */
	failVendor: undefined as string | undefined,
	/** The vendor of every provider the window registered, in registration order. */
	registered: [] as Array<{ vendor: string; provider: unknown }>,
	/** The dependencies each provider was built with, in registry order. */
	providers: [] as ProviderDeps[],
	providersDisposed: [] as string[],
	/** The vendors whose registration was disposed, in order. */
	disposedVendors: [] as string[],
	/** The agents whose models the window asked the workbench to list again, in order. */
	refreshed: [] as string[],
	published: 0,
	/** The dependencies the link was built with, and the listeners it was given. */
	linkDeps: [] as LinkDeps[],
	linkListeners: new Set<(state: unknown) => void>(),
	ensured: 0,
	disposed: 0,
	/** The relay, and the dependencies it was built with. */
	relays: [] as unknown[],
	relayDeps: [] as RelayDeps[],
	relayListeners: new Set<(state: unknown) => void>(),
	actions: [] as Array<Record<string, unknown>>,
	/** The sidebar view and the host it was registered with. */
	views: [] as Array<{ id: string; provider: unknown }>,
	hosts: [] as Array<{ transport: unknown; deps: { assetUri(relative: string): { path: string } } }>,
	commands: new Map<string, (...args: unknown[]) => unknown>(),
	logged: [] as Array<{ channel: string; message: string; level: string }>,
	shown: 0,
	executed: [] as string[],
	opened: [] as string[],
	copied: [] as string[],
	warnings: [] as unknown[][],
	quickPicks: [] as Array<Array<{ label: string; id: string }>>,
	/** Which entry the quick pick returns; `undefined` cancels it. */
	pick: undefined as number | undefined,
	/** Whether the mocked link can reach a server. */
	linkReady: true,
	/** The messages `showInformationMessage` showed, and the button it answers with. */
	info: [] as unknown[][],
	answer: undefined as string | undefined,
}));

vi.mock('vscode', () => {
	const disposable = () => ({ dispose() { } });
	return {
		ExtensionMode: { Production: 1, Development: 2, Test: 3 },
		lm: {
			registerLanguageModelChatProvider: (vendor: string, provider: unknown) => {
				if (mocks.failVendor === vendor) {
					throw new Error('registration refused');
				}
				mocks.registered.push({ vendor, provider });
				return { dispose() { mocks.disposedVendors.push(vendor); } };
			},
			selectChatModels: async () => [],
		},
		window: {
			createOutputChannel: (name: string) => ({
				info: (message: string) => { mocks.logged.push({ channel: name, message, level: 'info' }); },
				warn: (message: string) => { mocks.logged.push({ channel: name, message, level: 'warn' }); },
				error: (message: string) => { mocks.logged.push({ channel: name, message, level: 'error' }); },
				debug: (message: string) => { mocks.logged.push({ channel: name, message, level: 'debug' }); },
				show: () => { mocks.shown += 1; },
				dispose() { },
			}),
			registerWebviewViewProvider: (id: string, provider: unknown) => {
				mocks.views.push({ id, provider });
				return disposable();
			},
			showQuickPick: async (items: Array<{ label: string; id: string }>) => {
				mocks.quickPicks.push(items);
				return mocks.pick === undefined ? undefined : items[mocks.pick];
			},
			showWarningMessage: async (...args: unknown[]) => {
				mocks.warnings.push(args);
				return mocks.answer ?? 'Uninstall';
			},
			showInformationMessage: async (...args: unknown[]) => {
				mocks.info.push(args);
				return mocks.answer;
			},
		},
		commands: {
			registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
				mocks.commands.set(id, handler);
				return disposable();
			},
			executeCommand: async (id: string) => {
				mocks.executed.push(id);
			},
		},
		workspace: {
			get workspaceFolders() { return mocks.folders; },
			getConfiguration: () => ({ get: <T>(key: string, fallback?: T) => (key in mocks.config ? mocks.config[key] as T : fallback) }),
		},
		env: {
			openExternal: async (uri: { path: string }) => {
				mocks.opened.push(uri.path);
				return true;
			},
			clipboard: {
				writeText: async (text: string) => { mocks.copied.push(text); },
			},
		},
		Uri: {
			parse: (value: string) => ({ path: value }),
			joinPath: (base: { fsPath: string }, ...rest: string[]) => ({ path: path.join(base.fsPath, ...rest) }),
		},
	};
});
vi.mock('../../src/hosts/vscode/serverLink', () => ({
	ServerLink: class {
		constructor(deps: LinkDeps) { mocks.linkDeps.push(deps); }
		get state() { return undefined; }
		ensure() {
			mocks.ensured += 1;
			return Promise.resolve(mocks.linkReady
				? { kind: 'ready', endpoint: { baseUrl: 'http://127.0.0.1:8791' }, owned: true }
				: { kind: 'unavailable', reason: 'it is stopped' });
		}
		onDidChange(listener: (state: unknown) => void) {
			mocks.linkListeners.add(listener);
			return () => { mocks.linkListeners.delete(listener); };
		}
		dispose() {
			mocks.disposed += 1;
			return Promise.resolve();
		}
	},
}));
vi.mock('../../src/hosts/vscode/serverProvider', () => ({
	ServerProvider: class {
		constructor(private readonly deps: ProviderDeps) { mocks.providers.push(deps); }
		publishModels() {
			mocks.published += 1;
			return Promise.resolve();
		}
		refresh() { mocks.refreshed.push(this.deps.agentId); }
		dispose() { mocks.providersDisposed.push(this.deps.agentId); }
	},
}));
vi.mock('../../src/sidebar/relay', () => ({
	SidebarRelay: class {
		constructor(deps: RelayDeps) {
			mocks.relayDeps.push(deps);
			mocks.relays.push(this);
		}
		send(action: Record<string, unknown>) { mocks.actions.push(action); }
		onState(listener: (state: unknown) => void) {
			mocks.relayListeners.add(listener);
			return () => { mocks.relayListeners.delete(listener); };
		}
		dispose() { }
	},
}));
vi.mock('../../src/sidebar/host', () => ({
	SidebarHost: class {
		constructor(readonly transport: unknown, readonly deps: { assetUri(relative: string): { path: string } }) {
			mocks.hosts.push({ transport, deps });
		}
	},
}));

import { activate, deactivate } from '../../src/extension';

/** A store root of its own for one test, so nothing touches the user's home folder. */
const storeRoots: string[] = [];
/** The extension's own folder for one test. */
let extensionDir = '';
/** The extension's global storage folder for the same test. */
let globalStorage = '';
/** The store root activation settles on, for the same test. */
let root = '';
/** The secret storage the window hands `activate`, for the same test. */
let contextSecrets: unknown = undefined;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-extension-'));
	storeRoots.push(root);
	globalStorage = path.join(root, 'global-storage');
	extensionDir = path.join(root, 'extension');
	process.env.ACP_HUB_HOME = root;
	mocks.folders = undefined;
	mocks.failVendor = undefined;
	mocks.registered.length = 0;
	mocks.providers.length = 0;
	mocks.providersDisposed.length = 0;
	mocks.disposedVendors.length = 0;
	mocks.refreshed.length = 0;
	mocks.published = 0;
	mocks.linkDeps.length = 0;
	mocks.linkListeners.clear();
	mocks.ensured = 0;
	mocks.disposed = 0;
	mocks.relays.length = 0;
	mocks.relayDeps.length = 0;
	mocks.relayListeners.clear();
	mocks.actions.length = 0;
	mocks.views.length = 0;
	mocks.hosts.length = 0;
	mocks.commands.clear();
	mocks.logged.length = 0;
	mocks.shown = 0;
	mocks.executed.length = 0;
	mocks.opened.length = 0;
	mocks.copied.length = 0;
	mocks.warnings.length = 0;
	mocks.quickPicks.length = 0;
	mocks.pick = undefined;
	mocks.linkReady = true;
	mocks.info.length = 0;
	mocks.answer = undefined;
	contextSecrets = { get: async () => undefined, store: async () => undefined, delete: async () => undefined };
	for (const key of Object.keys(mocks.config)) {
		delete mocks.config[key];
	}
});

afterEach(async () => {
	Object.defineProperty(process, 'platform', realPlatform);
	delete process.env.ACP_HUB_HOME;
	delete process.env.COPILOT_PROVIDERS_CONFIG;
	vi.unstubAllGlobals();
	// The store writes in the background; let those writes land before the folder goes.
	await new Promise(resolve => setTimeout(resolve, 50));
	for (const directory of storeRoots.splice(0)) {
		try {
			fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		} catch { /* A leftover temp folder is not the test's business. */ }
	}
});

function contextOf(extensionMode = 2, packageJSON: unknown = { version: '1' }) {
	return {
		extensionMode,
		subscriptions: [] as Array<{ dispose(): unknown }>,
		globalStorageUri: { fsPath: globalStorage },
		extensionUri: { fsPath: extensionDir },
		extension: { packageJSON },
		globalState: { get: () => undefined, update: async () => undefined, keys: () => [] },
		secrets: contextSecrets,
	} as never;
}

function activateOnce(extensionMode?: number): Promise<void> {
	return activate(contextOf(extensionMode));
}

/** Stores one extra Claude account the way the server's config keeps it. */
function storeWorkAccount(): void {
	fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { accounts: { claude: [{ id: 'claude-work', name: 'Work' }] } } }));
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const onWindows = (): void => { Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' }); };

/** The extension folder as an installed one looks: a manifest for the headings, and a CLI file of the test's own. */
function prepareExtensionFolder(headings: Record<string, string> = {}): void {
	fs.mkdirSync(extensionDir, { recursive: true });
	const languageModelChatProviders = ['Claude Agent', 'Codex Agent', 'Google Agent'].map(vendor => ({ vendor, displayName: headings[vendor] ?? vendor }));
	fs.writeFileSync(path.join(extensionDir, 'package.json'), `${JSON.stringify({ name: 'acp-hub', contributes: { languageModelChatProviders } }, null, '\t')}\n`);
	process.env.COPILOT_PROVIDERS_CONFIG = path.join(root, 'copilot', 'providers.json');
}

/** The server's answers to a refresh and to a model list, so a sync has something to read. */
function stubServerModels(): void {
	const info = { name: 'Sonnet', family: 'f', version: '1', maxInputTokens: 1000, maxOutputTokens: 100, toolCalling: true, imageInput: false, efforts: [] };
	vi.stubGlobal('fetch', async (input: unknown) => {
		const url = String(input);
		if (url.endsWith('/v1/models/refresh')) {
			return new Response(JSON.stringify({ refreshed: ['claude', 'codex', 'google'] }), { status: 200 });
		}
		return new Response(JSON.stringify({ object: 'list', data: [{ id: 'claude/sonnet', object: 'model', created: 1, owned_by: 'claude', acp: info }] }), { status: 200 });
	});
}

function source(): string {
	return fs.readFileSync('src/extension.ts', 'utf8');
}

describe('the extension is a client of the server', () => {
	it('registers one provider per agent, under the vendor names of main', async () => {
		await activateOnce();

		expect(mocks.registered.map(entry => entry.vendor)).toEqual(['Claude Agent', 'Codex Agent', 'Google Agent']);
		expect(mocks.registered.map(entry => entry.vendor)).toEqual(packageJson.contributes.languageModelChatProviders.map(contribution => contribution.vendor));
		expect(mocks.providers.map(deps => deps.agentId)).toEqual(REGISTRY.agents.map(agent => agent.id));
		expect(mocks.providers.map(deps => deps.vendor)).toEqual(mocks.registered.map(entry => entry.vendor));
		// The Agents window lists nothing a provider does not republish.
		expect(mocks.published).toBe(3);
	});

	it('registers a provider for each stored account', async () => {
		onWindows();
		storeWorkAccount();

		await activateOnce();

		expect(mocks.registered.map(entry => entry.vendor)).toContain('Claude Agent · Work');
		const deps = mocks.providers.find(entry => entry.agentId === 'claude-work');
		expect(deps?.vendor).toBe('Claude Agent · Work');
		expect(deps?.isOffered?.()).toBeUndefined();
	});

	it('ignores stored accounts off Windows', async () => {
		Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
		storeWorkAccount();

		await activateOnce();

		expect(mocks.registered.map(entry => entry.vendor)).toEqual(['Claude Agent', 'Codex Agent', 'Google Agent']);
	});

	it('activation adds missing account vendors and asks for a reload', async () => {
		onWindows();
		storeWorkAccount();
		prepareExtensionFolder();
		mocks.answer = 'Reload Window';

		await activateOnce(1);
		await new Promise(resolve => setTimeout(resolve, 10));

		const vendors = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8')).contributes.languageModelChatProviders.map((entry: { vendor: string }) => entry.vendor);
		expect(vendors).toContain('Claude Agent · Work');
		expect(mocks.info.at(-1)).toEqual(['Reload the window to update the account groups in the model picker.', 'Reload Window']);
		expect(mocks.executed).toContain('workbench.action.reloadWindow');
	});

	it('registers a stored key provider at activation and keeps its group in the manifest', async () => {
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { providerAccounts: [{ id: 'opencode', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] }] } }));
		prepareExtensionFolder();

		await activateOnce(1);
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(mocks.registered.map(entry => entry.vendor)).toContain('OpenCode Go');
		expect(mocks.providers.find(entry => entry.agentId === 'opencode')?.isOffered?.()).toBeUndefined();
		const vendors = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8')).contributes.languageModelChatProviders.map((entry: { vendor: string }) => entry.vendor);
		expect(vendors).toContain('OpenCode Go');
	});

	it('asks a window that loaded without a group to reload, even when the manifest already has it', async () => {
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { providerAccounts: [{ id: 'opencode', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] }] } }));
		prepareExtensionFolder({});
		const manifest = path.join(extensionDir, 'package.json');
		const written = JSON.parse(fs.readFileSync(manifest, 'utf8'));
		written.contributes.languageModelChatProviders.push({ vendor: 'OpenCode Go', displayName: 'OpenCode Go' });
		fs.writeFileSync(manifest, `${JSON.stringify(written, null, '\t')}\n`);
		const before = fs.readFileSync(manifest, 'utf8');

		await activateOnce(1);
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(fs.readFileSync(manifest, 'utf8')).toBe(before);
		expect(mocks.info.at(-1)?.[0]).toBe('Reload the window to update the account groups in the model picker.');
	});

	it('does not ask a window that loaded the group to reload', async () => {
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { providerAccounts: [{ id: 'opencode', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] }] } }));
		prepareExtensionFolder({});
		const manifest = path.join(extensionDir, 'package.json');
		const written = JSON.parse(fs.readFileSync(manifest, 'utf8'));
		written.contributes.languageModelChatProviders.push({ vendor: 'OpenCode Go', displayName: 'OpenCode Go' });
		fs.writeFileSync(manifest, `${JSON.stringify(written, null, '\t')}\n`);

		await activate(contextOf(1, written));
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(mocks.info).toEqual([]);
	});

	it('keeps a vendor the entry asks it to keep when it rewrites the manifest', async () => {
		prepareExtensionFolder({});
		const manifest = path.join(extensionDir, 'package.json');
		const written = JSON.parse(fs.readFileSync(manifest, 'utf8'));
		written.contributes.languageModelChatProviders.push({ vendor: 'Kept Vendor', displayName: 'Kept' });
		fs.writeFileSync(manifest, `${JSON.stringify(written, null, '\t')}\n`);
		const before = fs.readFileSync(manifest, 'utf8');

		await activate(contextOf(1, written), { keptVendors: ['Kept Vendor'] });
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(fs.readFileSync(manifest, 'utf8')).toBe(before);
		expect(mocks.info).toEqual([]);
	});

	it('leaves the manifest alone unless the extension is installed', async () => {
		onWindows();
		storeWorkAccount();
		prepareExtensionFolder();
		const before = fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8');

		await activateOnce(2);

		expect(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8')).toBe(before);
		expect(mocks.info).toEqual([]);
	});

	it('a failed provider registration is logged, not thrown', async () => {
		onWindows();
		storeWorkAccount();
		mocks.failVendor = 'Claude Agent · Work';

		await expect(activateOnce()).resolves.toBeUndefined();

		expect(mocks.logged.some(entry => entry.level === 'warn' && entry.message.includes('claude-work'))).toBe(true);
		expect(mocks.providersDisposed).toEqual(['claude-work']);
	});

	it('registers a provider for an account the server reports later, once', async () => {
		onWindows();
		await activateOnce();
		const draw = (): void => {
			for (const listener of mocks.relayListeners) {
				listener({ agents: [
					{ id: 'claude', displayName: 'Claude Agent', vendor: 'Claude Agent', install: 'installed', enabled: true, added: true, accountsEnabled: true },
					{ id: 'claude-work', displayName: 'Claude Agent · Work', vendor: 'Claude Agent · Work', install: 'installed', enabled: true, added: true, accountOf: 'claude', accountName: 'Work' },
				] });
			}
		};

		draw();
		draw();

		expect(mocks.registered.filter(entry => entry.vendor === 'Claude Agent · Work')).toHaveLength(1);
		const deps = mocks.providers.find(entry => entry.agentId === 'claude-work');
		expect(deps?.isOffered?.()).toBe(true);
	});

	describe('following the server\'s account names', () => {
		const card = (fields: Record<string, unknown>) => ({ install: 'installed', enabled: true, added: true, accountsEnabled: true, displayName: 'Claude Agent', ...fields });
		const draw = (state: unknown): void => {
			for (const listener of mocks.relayListeners) {
				listener(state);
			}
		};
		const manifestVendors = (): string[] => JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8')).contributes.languageModelChatProviders.map((entry: { vendor: string }) => entry.vendor);
		/** The vendors that hold a registration now: every registration made, less the ones disposed. */
		const live = (): string[] => [...new Set(mocks.registered.map(entry => entry.vendor))]
			.filter(vendor => mocks.registered.filter(entry => entry.vendor === vendor).length > mocks.disposedVendors.filter(disposed => disposed === vendor).length);

		it('moves a renamed primary to its new group, and syncs that group into the manifest', async () => {
			prepareExtensionFolder();
			await activateOnce(1);
			await new Promise(resolve => setTimeout(resolve, 10));

			draw({ agents: [card({ id: 'claude', vendor: 'Claude Agent · Work', displayName: 'Claude Agent · Work', accountName: 'Work' })] });
			await new Promise(resolve => setTimeout(resolve, 10));

			expect(mocks.disposedVendors).toContain('Claude Agent');
			expect(mocks.providersDisposed).toContain('claude');
			expect(mocks.registered.filter(entry => entry.vendor === 'Claude Agent · Work')).toHaveLength(1);
			expect(mocks.providers.filter(deps => deps.agentId === 'claude').map(deps => deps.vendor)).toEqual(['Claude Agent', 'Claude Agent · Work']);
			expect(live()).not.toContain('Claude Agent');
			expect(manifestVendors()).toContain('Claude Agent · Work');
		});

		it('registers an extra that is the default in the base group', async () => {
			onWindows();
			await activateOnce();

			draw({ agents: [
				card({ id: 'claude', vendor: 'Claude Agent · Main', displayName: 'Claude Agent · Main', accountName: 'Main' }),
				card({ id: 'claude-k1', vendor: 'Claude Agent', accountOf: 'claude', accountName: '' }),
			] });

			expect(live()).toContain('Claude Agent');
			expect(mocks.providers.filter(deps => deps.vendor === 'Claude Agent').map(deps => deps.agentId)).toEqual(['claude', 'claude-k1']);
			expect(mocks.providersDisposed).toContain('claude');
		});

		it('re-registers a renamed primary off Windows too', async () => {
			Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
			await activateOnce();

			draw({ agents: [card({ id: 'claude', vendor: 'Claude Agent · Work', displayName: 'Claude Agent · Work', accountName: 'Work' })] });

			expect(live()).toContain('Claude Agent · Work');
			expect(live()).not.toContain('Claude Agent');
		});

		it('leaves a base group unregistered when no account is added under it', async () => {
			await activateOnce();

			draw({ agents: [card({ id: 'claude', vendor: 'Claude Agent', added: true }), card({ id: 'codex', vendor: 'Codex Agent', displayName: 'Codex Agent', added: false })] });

			expect(live()).toEqual(['Claude Agent']);
		});

		it('drops a registration whose group now belongs to another account', async () => {
			onWindows();
			await activateOnce();

			draw({ agents: [card({ id: 'claude', vendor: 'Claude Agent' })] });
			draw({ agents: [
				card({ id: 'claude', vendor: 'Claude Agent · Main', displayName: 'Claude Agent · Main' }),
				card({ id: 'claude-k1', vendor: 'Claude Agent', accountOf: 'claude' }),
			] });

			expect(mocks.providers.filter(deps => deps.vendor === 'Claude Agent').map(deps => deps.agentId)).toEqual(['claude', 'claude-k1']);
			expect(live()).toEqual(expect.arrayContaining(['Claude Agent', 'Claude Agent · Main']));
			expect(mocks.registered.filter(entry => entry.vendor === 'Claude Agent').length - mocks.disposedVendors.filter(vendor => vendor === 'Claude Agent').length).toBe(1);
		});

		it('registers the primary under its stored name before the server answers', async () => {
			fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ acpHub: { agentAccounts: { claude: [{ id: 'claude', name: 'Work', prefix: 'claude-work', aliases: [] }] } } }));

			await activateOnce();

			expect(mocks.registered.map(entry => entry.vendor)).toEqual(['Claude Agent · Work', 'Codex Agent', 'Google Agent']);
			expect(mocks.providers[0].agentId).toBe('claude');
		});
	});

	it('keeps the account groups and saved models while the server is away', async () => {
		onWindows();
		storeWorkAccount();
		prepareExtensionFolder();
		mocks.answer = 'Reload Window';
		await activateOnce(1);
		await new Promise(resolve => setTimeout(resolve, 10));
		const manifest = path.join(extensionDir, 'package.json');
		const before = fs.readFileSync(manifest, 'utf8');
		const prompts = mocks.info.length;

		for (const listener of mocks.relayListeners) {
			listener({ agents: [], linkError: 'The server is not reachable.' });
		}
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(fs.readFileSync(manifest, 'utf8')).toBe(before);
		expect(mocks.info).toHaveLength(prompts);
		for (const deps of mocks.providers) {
			expect(deps.isOffered?.(), deps.agentId).toBeUndefined();
		}
	});

	it('asks for the reload once when the same healthy state is drawn again', async () => {
		onWindows();
		prepareExtensionFolder();
		mocks.answer = 'Reload Window';
		await activateOnce(1);
		await new Promise(resolve => setTimeout(resolve, 10));
		const prompts = mocks.info.length;
		const state = { agents: [
			{ id: 'claude', displayName: 'Claude Agent', vendor: 'Claude Agent', install: 'installed', enabled: true, added: true, accountsEnabled: true },
			{ id: 'claude-work', displayName: 'Claude Agent · Work', vendor: 'Claude Agent · Work', install: 'installed', enabled: true, added: true, accountOf: 'claude', accountName: 'Work' },
		] };

		for (let round = 0; round < 2; round++) {
			for (const listener of mocks.relayListeners) {
				listener(state);
			}
			await new Promise(resolve => setTimeout(resolve, 10));
		}

		expect(mocks.info).toHaveLength(prompts + 1);
	});

	it('does not build an in-host ChatService', async () => {
		const text = source();
		expect(text).not.toMatch(/engine\/chat/);
		expect(text).not.toMatch(/core\/provider/);
		// Adapter code is the server's: the extension reads the registry, never the adapters.
		expect(text).not.toMatch(/core\/agents/);
		expect(text).toMatch(/hosts\/vscode\/serverLink/);
		expect(text).toMatch(/sidebar\/relay/);
	});

	it('starts or attaches to the server the settings name', async () => {
		await activateOnce();

		const deps = mocks.linkDeps[0];
		expect(deps.root).toBe(root);
		expect(deps.detached).toBe(true);
		expect(deps.idleMinutes).toBe(30);
		expect(deps.serverScript).toBe(path.join(extensionDir, 'dist', 'server.js'));
		expect(deps.extensionDir).toBe(extensionDir);
		expect(deps).not.toHaveProperty('promptsDir');
		// A server is reached, or started, as soon as the window loads.
		expect(mocks.ensured).toBeGreaterThan(0);
	});

	it('gives the link a channel for the server\'s lines apart from the window\'s own', async () => {
		await activateOnce();
		const deps = mocks.linkDeps[0];

		deps.log('a line the window wrote');
		deps.serverLog('a line the server wrote', 'warn');

		expect(mocks.logged.find(entry => entry.message === 'a line the window wrote')?.channel).toBe('ACP Hub');
		expect(mocks.logged.find(entry => entry.message === 'a line the server wrote')).toMatchObject({ channel: 'ACP Hub Server', level: 'warn' });
	});

	it('reads how long the server lives and whether it is detached from its own settings', async () => {
		mocks.config['server.idleTimeoutMinutes'] = 5;
		mocks.config['server.detached'] = false;
		await activateOnce();

		expect(mocks.linkDeps[0].idleMinutes).toBe(5);
		expect(mocks.linkDeps[0].detached).toBe(false);
	});

	it('reads whether a window may start the server by itself, and starts one unless it may not', async () => {
		await activateOnce();
		expect(mocks.linkDeps[0].autoStart, 'a window starts the server when the setting says nothing').toBe(true);

		mocks.linkDeps.length = 0;
		mocks.config['server.autoStart'] = false;
		await activateOnce();
		expect(mocks.linkDeps[0].autoStart).toBe(false);
	});

	it('writes the reason a server cannot be used to the output channel', async () => {
		await activateOnce();
		const reason = `The ACP Hub server on port 8791 rejected the token; check ${path.join(root, 'server.token')}.`;

		for (const listener of mocks.linkListeners) {
			listener({ kind: 'unavailable', reason });
		}

		const line = mocks.logged.find(entry => entry.message.includes(reason));
		expect(line).toBeDefined();
		expect(line?.level).toBe('warn');
	});

	it('gives each provider the window folder, or the agents folder when the window has none', async () => {
		await activateOnce();
		expect(mocks.providers[0].windowFolder()).toBe(agentsRoot(root));

		const folder = path.join(root, 'my repo');
		mocks.folders = [{ uri: { fsPath: folder } }];
		expect(mocks.providers[0].windowFolder()).toBe(folder);
	});

	it('registers the sidebar view over the relay', async () => {
		await activateOnce();

		expect(mocks.views.map(view => view.id)).toEqual(['acpHub.agents']);
		const host = mocks.hosts[0];
		expect(mocks.views[0].provider).toBeDefined();
		expect(host.transport).toBe(mocks.relays[0]);
		expect(host.deps.assetUri('dist/sidebar.js').path).toBe(path.join(extensionDir, 'dist', 'sidebar.js'));
	});

	it('hands the sidebar the window parts its relay needs', async () => {
		await activateOnce();
		const relay = mocks.relayDeps[0];

		await relay.openExternal('https://example.test/device');
		await relay.copyToClipboard('ABC-123');

		expect(mocks.opened).toEqual(['https://example.test/device']);
		expect(mocks.copied).toEqual(['ABC-123']);
		expect(relay.link).toBeDefined();
	});

	it('confirms an uninstall in a modal dialog before the server is asked', async () => {
		await activateOnce();

		const confirmed = await mocks.relayDeps[0].confirmUninstall('Claude Agent');

		expect(confirmed).toBe(true);
		expect(mocks.warnings[0][0]).toBe('Uninstall Claude Agent?');
		expect(mocks.warnings[0][1]).toMatchObject({ modal: true });
		expect(String((mocks.warnings[0][1] as { detail?: string }).detail)).toContain('Your sign-in, saved API key and settings are kept.');
		expect(mocks.warnings[0][2]).toBe('Uninstall');
	});

	it('registers the commands the manifest contributes, and runs them through the relay', async () => {
		mocks.pick = 1;
		await activateOnce();

		expect([...mocks.commands.keys()].sort()).toEqual(['acpHub.install', 'acpHub.refreshUsage', 'acpHub.showLogs', 'acpHub.showServerLogs', 'acpHub.signIn', 'acpHub.stopServer', 'acpHub.syncModels']);

		mocks.commands.get('acpHub.showLogs')?.();
		expect(mocks.shown).toBe(1);
		mocks.commands.get('acpHub.showServerLogs')?.();
		expect(mocks.shown, 'the server log opens a channel of its own').toBe(2);

		await mocks.commands.get('acpHub.signIn')?.();
		expect(mocks.quickPicks[0].map(item => item.label)).toEqual(['Claude Agent', 'Codex Agent', 'Google Agent']);
		expect(mocks.actions).toContainEqual({ type: 'signIn', agentId: 'codex' });

		await mocks.commands.get('acpHub.install')?.();
		expect(mocks.executed).toEqual(['acpHub.agents.focus']);

		await mocks.commands.get('acpHub.refreshUsage')?.();
		expect(mocks.actions.filter(action => action.type === 'refreshUsage').map(action => action.agentId)).toEqual(['claude', 'codex', 'google']);
	});

	it('warns instead of syncing when the server is unavailable', async () => {
		mocks.linkReady = false;
		await activateOnce();

		await mocks.commands.get('acpHub.syncModels')?.();

		expect(mocks.warnings.at(-1)?.[0]).toContain('not available');
		expect(mocks.info).toEqual([]);
	});

	it('re-lists every provider after a sync, and says what it wrote', async () => {
		prepareExtensionFolder();
		stubServerModels();
		await activateOnce();

		await mocks.commands.get('acpHub.syncModels')?.();

		expect(mocks.refreshed).toEqual(['claude', 'codex', 'google']);
		expect(mocks.info.at(-1)?.[0]).toContain('Synced');
	});

	it('offers a window reload only when the sync changed a provider heading', async () => {
		prepareExtensionFolder({ 'Claude Agent': 'Old Claude' });
		stubServerModels();
		mocks.answer = 'Reload Window';
		await activateOnce();

		await mocks.commands.get('acpHub.syncModels')?.();

		expect(mocks.info.at(-1)?.[1]).toBe('Reload Window');
		expect(mocks.executed).toContain('workbench.action.reloadWindow');
	});

	it('still offers the reload, and counts the models, when only the manifest could be written', async () => {
		prepareExtensionFolder({ 'Claude Agent': 'Old Claude' });
		fs.mkdirSync(path.dirname(process.env.COPILOT_PROVIDERS_CONFIG ?? ''), { recursive: true });
		fs.writeFileSync(process.env.COPILOT_PROVIDERS_CONFIG ?? '', 'not json');
		stubServerModels();
		mocks.answer = 'Reload Window';
		await activateOnce();

		await mocks.commands.get('acpHub.syncModels')?.();

		expect(mocks.warnings.at(-1)?.[0]).toContain('Synced 1 model(s) of 1 agent(s)');
		expect(mocks.warnings.at(-1)?.[1]).toBe('Reload Window');
		expect(mocks.executed).toContain('workbench.action.reloadWindow');
	});

	it('drops a cancelled sign-in, and nothing else', async () => {
		await activateOnce();

		await mocks.commands.get('acpHub.signIn')?.();

		expect(mocks.actions).toEqual([]);
	});

	it('deactivate stops the server this window owns', async () => {
		await activateOnce();

		await deactivate();

		expect(mocks.disposed).toBe(1);
	});

	it('asks the provider of an agent whose card changed to list its models again', async () => {
		await activateOnce();
		const card = (overrides: Record<string, unknown> = {}) => ({
			id: 'claude',
			displayName: 'Claude Agent',
			vendor: `${String(overrides.id ?? 'claude')[0].toUpperCase()}${String(overrides.id ?? 'claude').slice(1)} Agent`,
			added: true,
			install: 'installed',
			removable: true,
			signedIn: 'yes',
			enabled: true,
			visible: true,
			settings: [],
			usage: { status: 'idle', windows: [] },
			...overrides,
		});
		const draw = (...agents: unknown[]): void => {
			for (const listener of mocks.relayListeners) {
				listener({ agents });
			}
		};

		// The first snapshot is the first news of every card it holds.
		draw(card(), card({ id: 'codex' }), card({ id: 'google' }));
		expect(mocks.refreshed).toEqual(['claude', 'codex', 'google']);

		mocks.refreshed.length = 0;
		draw(card(), card({ id: 'codex' }), card({ id: 'google' }));
		expect(mocks.refreshed, 'an unchanged snapshot asks for nothing').toEqual([]);

		draw(card(), card({ id: 'codex', install: 'not-installed' }), card({ id: 'google', enabled: false }));
		expect(mocks.refreshed, 'the agents whose card changed are the ones listed again').toEqual(['codex', 'google']);

		mocks.refreshed.length = 0;
		draw(card(), card({ id: 'codex', install: 'not-installed' }), card({ id: 'google', enabled: false, busy: 'Signing in...' }));
		expect(mocks.refreshed, 'a busy line alone changes no model').toEqual([]);
	});
});

describe('the upgrade paths the extension still owns', () => {
	it('moves an agent the previous version installed in global storage into the shared root', async () => {
		const legacy = path.join(globalStorage, 'claude');
		fs.mkdirSync(legacy, { recursive: true });
		fs.writeFileSync(path.join(legacy, 'entry.js'), 'claude');

		await activateOnce();

		// The move runs before activation returns, so the server's first install check already finds the agent.
		expect(fs.readFileSync(path.join(root, 'agents', 'claude', 'entry.js'), 'utf8')).toBe('claude');
		expect(fs.existsSync(legacy)).toBe(false);
	});

});
