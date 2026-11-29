import type { VscodeMigrationContext } from '../../../../migrations/vscode/context';
import { fakeStore, type FakeStore } from '../store/fakeContext';

export interface FakeVscode extends FakeStore {
	readonly vscodeContext: VscodeMigrationContext;
	/** The old globalState, which a migration only reads. */
	readonly legacy: Map<string, unknown>;
}

/** A VS Code migration's context over maps, with the storage paths and settings the test gives. */
export function fakeVscode(values: {
	config?: Record<string, unknown>;
	state?: Record<string, unknown>;
	legacy?: Record<string, unknown> | null;
	saved?: Record<string, unknown>;
	globalStorageDir?: string;
	agentsRoot?: string;
	agentIds?: readonly string[];
	agentSettingKeys?: Record<string, readonly string[]>;
	copilotProvidersFile?: string;
} = {}): FakeVscode {
	const store = fakeStore({ config: values.config, state: values.state });
	const legacy = new Map<string, unknown>(Object.entries(values.legacy ?? {}));
	const saved = values.saved ?? {};
	const vscodeContext: VscodeMigrationContext = {
		...store.context,
		globalStorageDir: values.globalStorageDir ?? '',
		agentsRoot: values.agentsRoot ?? '',
		agentIds: values.agentIds ?? [],
		legacyState: values.legacy === null ? undefined : {
			get: <T>(key: string) => legacy.get(key) as T | undefined,
			keys: () => [...legacy.keys()],
		},
		savedSetting: section => saved[section],
		agentSettingKeys: values.agentSettingKeys ?? {},
		copilotProvidersFile: values.copilotProvidersFile ?? '',
	};
	return { ...store, vscodeContext, legacy };
}
