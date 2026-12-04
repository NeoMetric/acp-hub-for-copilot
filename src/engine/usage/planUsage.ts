import type { UsageWindow } from '../../core/adapter';
import type { Log } from '../../core/logging';

/** A reading younger than this is reused instead of asking the account again. */
export const PLAN_USAGE_FRESH_MS = 60_000;

/** Structurally matches UsageState; declared here so this module imports nothing from a path. */
export interface PlanUsageState {
	readonly status: 'unsupported' | 'idle' | 'loading' | 'ok' | 'unavailable' | 'error';
	readonly reading?: { readonly windows: readonly UsageWindow[]; readonly note?: string };
	readonly error?: string;
	readonly fetchedAt?: number;
	readonly signedIn?: boolean;
}

export interface PlanUsageAccount {
	readonly id: string;
	readonly name: string;
	readonly kind: 'agent' | 'provider';
	state(): PlanUsageState;
	/** Whether a refresh is cheap right now: never starts a process, never an onDemandOnly source. */
	canRefresh(): boolean;
	refresh(): Promise<void>;
}

export type PlanUsageStatus = PlanUsageState['status'] | 'signedOut' | 'unknown';

export interface PlanUsageEntry {
	readonly account: string;
	readonly name?: string;
	readonly kind?: 'agent' | 'provider';
	readonly status: PlanUsageStatus;
	readonly windows: readonly UsageWindow[];
	readonly note?: string;
	readonly error?: string;
	readonly ageSeconds?: number;
}

export interface PlanUsageDeps {
	accounts(): readonly PlanUsageAccount[];
	log: Log;
	now?(): number;
}

/** Reads the plan limits of every account from what is already known; a stale reading is refreshed in the background. */
export class PlanUsage {
	constructor(private readonly deps: PlanUsageDeps) { }

	read(only?: readonly string[]): PlanUsageEntry[] {
		const accounts = this.deps.accounts();
		if (!only) {
			return accounts.map(account => this.entry(account));
		}
		return only.map(id => {
			const account = accounts.find(candidate => candidate.id === id);
			return account ? this.entry(account) : { account: id, status: 'unknown', windows: [] };
		});
	}

	private entry(account: PlanUsageAccount): PlanUsageEntry {
		const state = account.state();
		const now = (this.deps.now ?? Date.now)();
		this.refreshIfStale(account, state, now);
		return {
			account: account.id,
			name: account.name,
			kind: account.kind,
			status: state.signedIn === false ? 'signedOut' : state.status,
			windows: state.reading?.windows ?? [],
			...(state.reading?.note !== undefined ? { note: state.reading.note } : {}),
			...(state.error !== undefined ? { error: state.error } : {}),
			...(state.fetchedAt !== undefined ? { ageSeconds: Math.floor((now - state.fetchedAt) / 1000) } : {}),
		};
	}

	private refreshIfStale(account: PlanUsageAccount, state: PlanUsageState, now: number): void {
		const stale = state.fetchedAt === undefined || now - state.fetchedAt >= PLAN_USAGE_FRESH_MS;
		if (state.status === 'loading' || !stale || !account.canRefresh()) {
			return;
		}
		account.refresh().catch(error => {
			const message = error instanceof Error ? error.message : String(error);
			this.deps.log(`Could not refresh the plan usage of ${account.id}: ${message}`, 'warn');
		});
	}
}
