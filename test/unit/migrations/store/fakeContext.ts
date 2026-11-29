import type { StoreMigrationContext } from '../../../../migrations/store/context';

export interface FakeStore {
	readonly context: StoreMigrationContext;
	readonly config: Map<string, unknown>;
	readonly state: Map<string, unknown>;
	/** The keys written to the config, in order. */
	readonly configWrites: string[];
	/** The keys written to the state, in order. */
	readonly stateWrites: string[];
	/** The messages the migration logged, with their level. */
	readonly logs: Array<{ message: string; level: string }>;
}

/** A store migration's context over two maps, remembering what was written. */
export function fakeStore(values: { config?: Record<string, unknown>; state?: Record<string, unknown> } = {}): FakeStore {
	const config = new Map<string, unknown>(Object.entries(values.config ?? {}));
	const state = new Map<string, unknown>(Object.entries(values.state ?? {}));
	const configWrites: string[] = [];
	const stateWrites: string[] = [];
	const logs: Array<{ message: string; level: string }> = [];
	const context: StoreMigrationContext = {
		config: {
			get: <T>(key: string) => config.get(key) as T | undefined,
			set: async (key, value) => { configWrites.push(key); config.set(key, value); },
		},
		state: {
			get: <T>(key: string) => state.get(key) as T | undefined,
			update: async (key, value) => { stateWrites.push(key); state.set(key, value); },
			keys: () => [...state.keys()],
		},
		log: (message, level = 'info') => { logs.push({ message, level }); },
	};
	return { context, config, state, configWrites, stateWrites, logs };
}
