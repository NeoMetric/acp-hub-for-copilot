/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { nativeAdapterOf } from '../../adapters/native';
import type { AgentAdapter, AgentSettings, LaunchContext } from '../../core/adapter';
import { withScope } from '../../core/logging';
import { AdapterNotInstalledError, type AgentClientDeps } from '../acp/agentClient';
import type { Log } from '../ports/host';
import type { AgentApi } from './agentApi';
import { NativeClient } from './nativeClient';

/** How long an AHP agent process may sit unused before it is stopped. */
export const NATIVE_IDLE_MS = 5 * 60_000;

/** One agent as the AHP runs use it: a process of their own, apart from the chat-completions one. */
export interface RunAgent {
	/** The native copy of the adapter. */
	readonly adapter: AgentAdapter;
	readonly enabled: boolean;
	/** As last resolved. */
	readonly settings: AgentSettings | undefined;
	client(): Promise<AgentApi>;
	/** Keeps the process up until the returned release is called. */
	retain(): () => void;
}

export interface NativeAgentsDeps {
	adapterOf(id: string): AgentAdapter | undefined;
	isEnabled(adapter: AgentAdapter): boolean;
	resolveLaunch(adapter: AgentAdapter): Promise<LaunchContext | undefined>;
	/** The switched-off fragment of an account, as it stands now; read on every launch and session. */
	toolConfigOf?(id: string): Record<string, unknown>;
	readonly log: Log;
	readonly clientVersion?: string;
	readonly idleMs?: number;
	createClient?(adapter: AgentAdapter, ctx: LaunchContext, deps: AgentClientDeps): AgentApi;
}

/** The AHP agent processes: one per agent, started on first use and stopped when nothing holds them. */
export class NativeAgents {

	private readonly agents = new Map<string, NativeAgent>();

	constructor(private readonly deps: NativeAgentsDeps) { }

	/** `undefined` for an unknown id. */
	agentOf(id: string): RunAgent | undefined {
		const known = this.agents.get(id);
		if (known) {
			return known;
		}
		const base = this.deps.adapterOf(id);
		if (!base) {
			return undefined;
		}
		const adapter = nativeAdapterOf(base, () => this.deps.toolConfigOf?.(id) ?? {});
		const agent = new NativeAgent(adapter, this.deps);
		this.agents.set(id, agent);
		return agent;
	}

	/** Stops and drops the agent of an account that is gone, so an account added under the same id starts afresh. */
	async forget(id: string): Promise<void> {
		this.agents.get(id)?.dispose();
		this.agents.delete(id);
	}

	/**
	 * Restarts the running process of an agent, as the control page does for the chat-completions one. The
	 * client stays, so open runs see the change and reopen their sessions; nothing starts when none runs.
	 */
	async restart(id: string): Promise<void> {
		await this.agents.get(id)?.restart();
	}

	async dispose(): Promise<void> {
		for (const agent of this.agents.values()) {
			agent.dispose();
		}
	}
}

class NativeAgent implements RunAgent {

	private current: AgentApi | undefined;
	private creation: Promise<AgentApi> | undefined;
	private launch: LaunchContext | undefined;
	private retains = 0;
	private disposed = false;
	/** Counts stops, so a start that was running while one happened knows not to go on. */
	private generation = 0;
	private timer: NodeJS.Timeout | undefined;
	private readonly log: Log;

	constructor(readonly adapter: AgentAdapter, private readonly deps: NativeAgentsDeps) {
		this.log = withScope(deps.log, adapter.id);
	}

	get enabled(): boolean {
		return this.deps.isEnabled(this.adapter);
	}

	get settings(): AgentSettings | undefined {
		return this.launch?.settings;
	}

	client(): Promise<AgentApi> {
		if (this.disposed) {
			return Promise.reject(new Error(`The ${this.adapter.displayName} agent was shut down.`));
		}
		if (this.current) {
			return Promise.resolve(this.current);
		}
		this.creation ??= this.start().finally(() => {
			this.creation = undefined;
		});
		return this.creation;
	}

	retain(): () => void {
		this.retains++;
		this.clearTimer();
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this.retains--;
			this.scheduleIdleStop();
		};
	}

	async restart(): Promise<void> {
		await this.current?.restart();
	}

	/** Stops the process now. */
	stop(): void {
		this.generation++;
		this.clearTimer();
		const client = this.current;
		this.current = undefined;
		client?.dispose();
	}

	/** Stops the process for good; the agent starts no other. */
	dispose(): void {
		this.disposed = true;
		this.stop();
	}

	private async start(): Promise<AgentApi> {
		const generation = this.generation;
		const resolved = await this.deps.resolveLaunch(this.adapter);
		if (!resolved) {
			throw new AdapterNotInstalledError(this.adapter.displayName);
		}
		if (generation !== this.generation) {
			throw new Error(`The ${this.adapter.displayName} agent was stopped while it started.`);
		}
		this.launch = resolved;
		// The account folder stays the storage of the launch, so the account's environment points at it; the
		// process itself runs and keeps its records under `ahp`, which the chat-completions process never touches.
		const root = path.join(resolved.storageDir, 'ahp');
		const workspaceFolder = path.join(root, 'workspace');
		fs.mkdirSync(workspaceFolder, { recursive: true });
		const ctx: LaunchContext = { ...resolved, workspaceFolder };
		const deps: AgentClientDeps = { log: this.log, storageDir: root, clientVersion: this.deps.clientVersion ?? '' };
		const client = this.deps.createClient ? this.deps.createClient(this.adapter, ctx, deps) : new NativeClient(this.adapter, ctx, deps);
		client.onDidChange(change => {
			// The process is gone; the next ask starts a new one.
			if (change !== 'restarted' && this.current === client) {
				this.stop();
			}
		});
		this.current = client;
		this.scheduleIdleStop();
		return client;
	}

	private scheduleIdleStop(): void {
		this.clearTimer();
		if (this.retains > 0 || !this.current) {
			return;
		}
		this.timer = setTimeout(() => this.stop(), this.deps.idleMs ?? NATIVE_IDLE_MS);
		this.timer.unref();
	}

	private clearTimer(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}
}
