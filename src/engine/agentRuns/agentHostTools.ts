/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { scanAppsOf as nativeScanAppsOf, scanToolsOf as nativeScanToolsOf, type ScannedApp, type ScannedTools } from '../../adapters/native';
import type { LaunchContext } from '../../core/adapter';
import type { ToolGroupSpec } from '../../core/vendors';
import type { Log } from '../ports/host';
import type { StateStore } from '../ports/state';
import { catalogueOf, groupState, offFragment } from './toolCatalogue';

export interface ToolPanelView {
	accountId: string;
	title: string;
	total?: number;
	foundAt?: number;
	/** When the agent last reported its own tools, in epoch milliseconds. */
	toolsFoundAt?: number;
	scans: boolean;
	/** Whether the account's apps are being looked for, and why the last look failed. */
	scanning: boolean;
	scanError?: string;
	/** Whether the agent is listing its own tools, and why the last listing failed. */
	listing?: boolean;
	toolsError?: string;
	groups: Array<{ id: string; label: string; names: string[]; state: 'required' | 'switchable' | 'readOnly'; on: boolean }>;
	hubGroups: Array<{ id: string; label: string; names: string[]; state: 'required' | 'switchable'; on: boolean }>;
	apps?: { label: string; items: Array<{ id: string; name: string; tools: number; names: string[]; on: boolean; isNew: boolean }> };
	offCount: number;
}

type ToolScanner = (ctx: LaunchContext, accountEnv: Record<string, string>, timeoutMs: number, signal?: AbortSignal) => Promise<ScannedTools>;

export interface AgentHostToolsView {
	panels: ToolPanelView[];
}

export interface AgentHostToolsDeps {
	/** The enabled accounts, in the order the Agents tab lists them. */
	accounts(): Array<{ id: string; typeId: string; title: string }>;
	state: StateStore;
	launchOf(accountId: string): Promise<LaunchContext | undefined>;
	restart(accountId: string): Promise<void>;
	/** Resolves once no turn of the account runs. */
	whenIdle(accountId: string): Promise<void>;
	/** Whether a turn of the account runs right now; checked again just before a restart, so a turn that began after the wait is not cut. */
	isBusy?(accountId: string): boolean;
	log: Log;
	now?(): number;
	/** How long a scan may take; 20 seconds when absent. */
	scanTimeoutMs?: number;
	/** How an agent's apps are listed; the native adapters' by default. */
	scanAppsOf?(typeId: string): ((ctx: LaunchContext, timeoutMs: number, signal?: AbortSignal) => Promise<ScannedApp[]>) | undefined;
	/** How an agent's own tools are listed; the native adapters' by default. */
	scanToolsOf?(typeId: string): ToolScanner | undefined;
	/** The account's sign-in environment, which a tool scan runs with. */
	accountEnvOf?(accountId: string, ctx: LaunchContext): Record<string, string>;
	/** The hub's own tool groups, offered to every account's agent. */
	hubGroups?(): ReadonlyArray<{ id: string; label: string; required: boolean; names: readonly string[] }>;
	/** Calls the listener when the hub's tool groups change; returns how to stop. */
	onHubGroupsChange?(listener: () => void): () => void;
}

interface StoredTools {
	offGroups: string[];
	offApps: string[];
	offHubGroups: string[];
	seenApps?: string[];
}

interface ScanResult {
	apps: ScannedApp[];
	foundAt?: number;
	error?: string;
	scanning: boolean;
}

interface ToolScanResult {
	tools?: ScannedTools;
	foundAt?: number;
	error?: string;
	scanning: boolean;
}

const DEFAULT_SCAN_TIMEOUT_MS = 20_000;

const stringsOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/**
 * What the user switched off for each account's AHP agent, and the apps a scan found. It hands each
 * native adapter the merged switched-off fragment, and restarts an account's process once no turn runs.
 */
export class AgentHostTools {

	private readonly scans = new Map<string, ScanResult>();
	private readonly toolScans = new Map<string, ToolScanResult>();
	private readonly running = new Map<string, Promise<void>>();
	private readonly restarts = new Map<string, Promise<void>>();
	private readonly listeners = new Set<() => void>();
	private readonly aborter = new AbortController();
	private disposed = false;
	private readonly stopHubGroups: (() => void) | undefined;

	constructor(private readonly deps: AgentHostToolsDeps) {
		this.stopHubGroups = deps.onHubGroupsChange?.(() => this.fire());
	}

	view(): AgentHostToolsView {
		return { panels: this.accounts().map(account => this.panelOf(account)) };
	}

	onDidChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	/** The switched-off fragment of an account, as it stands now. */
	toolConfigOf(accountId: string): Record<string, unknown> {
		const account = this.deps.accounts().find(candidate => candidate.id === accountId);
		const catalogue = account ? catalogueOf(account.typeId) : undefined;
		if (!catalogue) {
			return {};
		}
		const stored = this.read(accountId);
		return offFragment(catalogue, stored.offGroups, stored.offApps);
	}

	async setGroup(accountId: string, groupId: string, on: boolean): Promise<void> {
		const account = this.deps.accounts().find(candidate => candidate.id === accountId);
		const group = account ? catalogueOf(account.typeId)?.groups.find(candidate => candidate.id === groupId) : undefined;
		if (!group || groupState(group) !== 'switchable') {
			return;
		}
		const stored = this.read(accountId);
		const offGroups = withMembership(stored.offGroups, groupId, !on);
		if (offGroups.length === stored.offGroups.length) {
			return;
		}
		await this.save(accountId, { ...stored, offGroups });
		this.applyChange(accountId);
	}

	/** The hub groups an account switched off; read when a run opens. */
	hubGroupsOff(accountId: string): string[] {
		return this.read(accountId).offHubGroups;
	}

	/** Takes effect at the next run, so the agent's process is not restarted. */
	async setHubGroup(accountId: string, groupId: string, on: boolean): Promise<void> {
		const known = this.deps.accounts().some(account => account.id === accountId);
		const group = this.deps.hubGroups?.().find(candidate => candidate.id === groupId);
		if (!known || !group || group.required) {
			return;
		}
		const stored = this.read(accountId);
		const offHubGroups = withMembership(stored.offHubGroups, groupId, !on);
		if (offHubGroups.length === stored.offHubGroups.length) {
			return;
		}
		await this.save(accountId, { ...stored, offHubGroups });
	}

	async setApp(accountId: string, appId: string, on: boolean): Promise<void> {
		const stored = this.read(accountId);
		// An app that is off may be switched on though a scan no longer lists it; switching off needs a listed app.
		const known = on ? stored.offApps.includes(appId) : this.scans.get(accountId)?.apps.some(app => app.id === appId);
		if (!known) {
			return;
		}
		const offApps = withMembership(stored.offApps, appId, !on);
		if (offApps.length === stored.offApps.length) {
			return;
		}
		await this.save(accountId, { ...stored, offApps });
		this.applyChange(accountId);
	}

	/** Scans the apps and the tools of one account, or of every account that can be scanned. */
	async scan(accountId?: string): Promise<void> {
		const accounts = this.accounts().filter(account => (accountId === undefined || account.id === accountId) && this.scansOf(account.typeId));
		await Promise.all(accounts.map(account => this.scanOne(account)));
	}

	/** Takes every app found so far as seen. */
	async markSeen(): Promise<void> {
		for (const account of this.accounts()) {
			const apps = this.scans.get(account.id)?.apps ?? [];
			const stored = this.read(account.id);
			const seen = [...new Set([...(stored.seenApps ?? []), ...apps.map(app => app.id)])];
			if (apps.length > 0 && seen.length !== (stored.seenApps ?? []).length) {
				await this.save(account.id, { ...stored, seenApps: seen });
			}
		}
		this.fire();
	}

	newApps(): Array<{ accountId: string; title: string; names: string[] }> {
		return this.accounts().flatMap(account => {
			const names = (this.panelOf(account).apps?.items ?? []).filter(app => app.isNew).map(app => app.name);
			return names.length > 0 ? [{ accountId: account.id, title: account.title, names }] : [];
		});
	}

	private accounts(): Array<{ id: string; typeId: string; title: string }> {
		return this.deps.accounts();
	}

	private scannerOf(typeId: string): ReturnType<NonNullable<AgentHostToolsDeps['scanAppsOf']>> {
		return (this.deps.scanAppsOf ?? nativeScanAppsOf)(typeId);
	}

	private toolScannerOf(typeId: string): ToolScanner | undefined {
		return (this.deps.scanToolsOf ?? nativeScanToolsOf)(typeId);
	}

	private scansOf(typeId: string): boolean {
		return this.scannerOf(typeId) !== undefined || this.toolScannerOf(typeId) !== undefined;
	}

	private read(accountId: string): StoredTools {
		const value = this.deps.state.get<Partial<StoredTools>>(`ahp.tools.${accountId}`);
		return {
			offGroups: stringsOf(value?.offGroups),
			offApps: stringsOf(value?.offApps),
			offHubGroups: stringsOf(value?.offHubGroups),
			...(Array.isArray(value?.seenApps) ? { seenApps: stringsOf(value.seenApps) } : {}),
		};
	}

	private async save(accountId: string, stored: StoredTools): Promise<void> {
		await this.deps.state.update(`ahp.tools.${accountId}`, stored);
		this.fire();
	}

	private fire(): void {
		for (const listener of [...this.listeners]) {
			listener();
		}
	}

	/** Cancels the running scans, so no process outlives the hub. */
	dispose(): void {
		this.disposed = true;
		this.stopHubGroups?.();
		this.aborter.abort();
	}

	/** Restarts the account's process in the background once no turn runs; flips that land while that wait lasts share it. */
	private applyChange(accountId: string): void {
		if (this.restarts.has(accountId)) {
			return;
		}
		const restart = (async () => {
			try {
				do {
					await this.deps.whenIdle(accountId);
				} while (this.deps.isBusy?.(accountId));
			} finally {
				this.restarts.delete(accountId);
			}
			if (!this.disposed) {
				await this.deps.restart(accountId);
			}
		})().catch(error => {
			this.deps.log(`Could not restart ${accountId} for the tool change: ${error instanceof Error ? error.message : String(error)}`, 'warn');
		});
		this.restarts.set(accountId, restart);
	}

	private scanOne(account: { id: string; typeId: string }): Promise<void> {
		const running = this.running.get(account.id);
		if (running) {
			return running;
		}
		const scan = (async () => {
			const appScanner = this.scannerOf(account.typeId);
			const toolScanner = this.toolScannerOf(account.typeId);
			const previous = this.scans.get(account.id);
			const previousTools = this.toolScans.get(account.id);
			if (appScanner) {
				this.scans.set(account.id, { apps: previous?.apps ?? [], foundAt: previous?.foundAt, error: previous?.error, scanning: true });
			}
			if (toolScanner) {
				this.toolScans.set(account.id, { ...previousTools, scanning: true });
			}
			this.fire();
			try {
				let ctx: LaunchContext | undefined;
				try {
					ctx = await this.deps.launchOf(account.id);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					this.failApps(account.id, previous, message);
					this.failTools(account.id, previousTools, message);
					return;
				}
				await Promise.all([
					appScanner ? this.scanApps(account.id, ctx, appScanner, previous) : undefined,
					toolScanner ? this.scanTools(account.id, ctx, toolScanner, previousTools) : undefined,
				]);
			} finally {
				this.running.delete(account.id);
				this.fire();
			}
		})();
		this.running.set(account.id, scan);
		return scan;
	}

	private async scanApps(accountId: string, ctx: LaunchContext | undefined, scanner: NonNullable<ReturnType<AgentHostTools['scannerOf']>>, previous: ScanResult | undefined): Promise<void> {
		if (!ctx) {
			this.scans.set(accountId, { apps: previous?.apps ?? [], foundAt: previous?.foundAt, error: previous?.error, scanning: false });
			return;
		}
		try {
			const apps = await scanner(ctx, this.deps.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS, this.aborter.signal);
			this.scans.set(accountId, { apps, foundAt: this.deps.now?.() ?? Date.now(), scanning: false });
			const stored = this.read(accountId);
			// An account that is not signed in lists no apps; no baseline, so signing in later marks none new.
			if (apps.length > 0 && stored.seenApps === undefined) {
				await this.save(accountId, { ...stored, seenApps: apps.map(app => app.id) });
			}
		} catch (error) {
			this.failApps(accountId, previous, error instanceof Error ? error.message : String(error));
		}
	}

	private failApps(accountId: string, previous: ScanResult | undefined, message: string): void {
		if (!this.scans.has(accountId)) {
			return;
		}
		this.scans.set(accountId, { apps: previous?.apps ?? [], foundAt: previous?.foundAt, error: message, scanning: false });
		if (!this.disposed) {
			this.deps.log(`Could not scan the apps of ${accountId}: ${message}`, 'warn');
		}
	}

	private async scanTools(accountId: string, ctx: LaunchContext | undefined, scanner: ToolScanner, previous: ToolScanResult | undefined): Promise<void> {
		if (!ctx) {
			this.toolScans.set(accountId, { ...previous, scanning: false });
			return;
		}
		try {
			const tools = await scanner(ctx, this.deps.accountEnvOf?.(accountId, ctx) ?? {}, this.deps.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS, this.aborter.signal);
			this.toolScans.set(accountId, { tools, foundAt: this.deps.now?.() ?? Date.now(), scanning: false });
		} catch (error) {
			this.failTools(accountId, previous, error instanceof Error ? error.message : String(error));
		}
	}

	private failTools(accountId: string, previous: ToolScanResult | undefined, message: string): void {
		if (!this.toolScans.has(accountId)) {
			return;
		}
		this.toolScans.set(accountId, { tools: previous?.tools, foundAt: previous?.foundAt, error: message, scanning: false });
		if (!this.disposed) {
			this.deps.log(`Could not list the tools of ${accountId}: ${message}`, 'warn');
		}
	}

	private panelOf(account: { id: string; typeId: string; title: string }): ToolPanelView {
		const catalogue = catalogueOf(account.typeId);
		const stored = this.read(account.id);
		const scanned = this.scans.get(account.id);
		const toolScan = this.toolScans.get(account.id);
		const groups = [
			...groupsOf(catalogue?.groups ?? [], toolScan?.tools?.names).map(({ group, names }) => {
				const state = groupState(group);
				return { id: group.id, label: group.label, names, state, on: state !== 'switchable' || !stored.offGroups.includes(group.id) };
			}),
			...otherGroupsOf(catalogue?.groups ?? [], toolScan?.tools),
		];
		const apps = scanned?.apps ?? [];
		const items = apps.map(app => ({
			id: app.id,
			name: app.name,
			tools: app.tools,
			names: [...app.names],
			on: !stored.offApps.includes(app.id),
			isNew: stored.seenApps !== undefined && !stored.seenApps.includes(app.id),
		}));
		const hubGroups = (this.deps.hubGroups?.() ?? []).map(group => ({
			id: group.id,
			label: group.label,
			names: [...group.names],
			state: group.required ? 'required' as const : 'switchable' as const,
			on: group.required || !stored.offHubGroups.includes(group.id),
		}));
		const offNames = [...groups, ...hubGroups].filter(group => !group.on).reduce((count, group) => count + group.names.length, 0);
		const offTools = items.filter(item => !item.on).reduce((count, item) => count + item.tools, 0);
		return {
			accountId: account.id,
			title: account.title,
			total: [...groups, ...hubGroups].reduce((count, group) => count + group.names.length, 0) + apps.reduce((count, app) => count + app.tools, 0),
			...(scanned?.foundAt === undefined ? {} : { foundAt: scanned.foundAt }),
			...(toolScan?.foundAt === undefined ? {} : { toolsFoundAt: toolScan.foundAt }),
			scans: this.scansOf(account.typeId),
			scanning: scanned?.scanning ?? false,
			...(scanned?.error === undefined ? {} : { scanError: scanned.error }),
			listing: toolScan?.scanning ?? false,
			...(toolScan?.error === undefined ? {} : { toolsError: toolScan.error }),
			groups,
			hubGroups,
			...(catalogue?.apps ? { apps: { label: catalogue.apps.label, items } } : {}),
			offCount: offNames + offTools,
		};
	}
}

/** Whether a hand-written name stands for a reported one; a name ending in `.*` stands for every name it starts. */
function covers(written: string, reported: string): boolean {
	return written.endsWith('.*') ? reported.startsWith(written.slice(0, -1)) : written === reported;
}

/**
 * Each catalogue group with the names the agent reported for it, in the agent's order. A group whose tools the
 * agent did not report (or an agent that reports none) keeps its hand-written names.
 */
function groupsOf(groups: readonly ToolGroupSpec[], reported: readonly string[] | undefined): Array<{ group: ToolGroupSpec; names: string[] }> {
	const claimed = new Set<string>();
	return groups.map(group => {
		const names = (reported ?? []).filter(name => !claimed.has(name) && group.names.some(written => covers(written, name)));
		names.forEach(name => claimed.add(name));
		return { group, names: names.length > 0 ? names : [...group.names] };
	});
}

/** The reported tools no catalogue group has, as Other, and each MCP server of the agent's own as a group. */
function otherGroupsOf(groups: readonly ToolGroupSpec[], reported: ScannedTools | undefined): ToolPanelView['groups'] {
	if (!reported) {
		return [];
	}
	const other = reported.names.filter(name => !groups.some(group => group.names.some(written => covers(written, name))));
	return [
		...(other.length > 0 ? [{ id: 'other', label: 'Other', names: other, state: 'readOnly' as const, on: true }] : []),
		...reported.servers.map(server => ({ id: `mcp:${server.name}`, label: server.name, names: [...server.tools], state: 'readOnly' as const, on: true })),
	];
}

function withMembership(list: readonly string[], id: string, present: boolean): string[] {
	const rest = list.filter(item => item !== id);
	return present ? [...rest, id] : rest;
}
