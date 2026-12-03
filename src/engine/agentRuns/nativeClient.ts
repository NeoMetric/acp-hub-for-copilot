/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { nativeSubagentsOf, nativeToolUpdateOf, pluginInstallerOf } from '../../adapters/native';
import type { AgentAdapter, LaunchContext } from '../../core/adapter';
import { AgentClient, type AcpSessionUpdate, type AgentClientDeps, type CreateSessionOptions, type ForkPoint, type PromptHandlers, type PromptResult } from '../acp/agentClient';
import type { AcpContentBlock, AgentSession } from '../acp/protocol';
import { NativeSessionUpdates } from './nativeSessionUpdates';
import { NativeSubagentLoader } from './nativeSubagentLoader';

/** The AHP transport adds native child-session routing; the chat-completions transport stays untouched. */
export class NativeClient extends AgentClient {
	private readonly updates = new NativeSessionUpdates();
	private readonly titleListeners = new Set<(sessionId: string, title: string) => void>();
	/** Where each open session runs, which a subagent it starts is loaded with. */
	private readonly opened = new Map<string, Pick<CreateSessionOptions, 'cwd' | 'mcpServers'>>();
	/** The subagents the loader follows, which a cancel of their parent also cancels. */
	private readonly loadedChildren = new Set<string>();
	private readonly loader: NativeSubagentLoader | undefined;

	constructor(private readonly nativeAdapter: AgentAdapter, private launchContext: LaunchContext, deps: AgentClientDeps) {
		super(nativeAdapter, launchContext, deps);
		const subagents = nativeSubagentsOf(nativeAdapter);
		this.loader = subagents && new NativeSubagentLoader({
			subagents,
			load: async (childId, parentSessionId) => {
				const where = this.opened.get(parentSessionId);
				if (!where) {
					throw new Error(`session ${parentSessionId} is not open`);
				}
				return (await this.loadSession(childId, where.cwd, where.mcpServers)).configOptions ?? [];
			},
			adopt: (childId, parentSessionId, callId) => {
				this.loadedChildren.add(childId);
				this.updates.adopt(childId, parentSessionId, callId);
			},
			deliver: notification => this.deliver(notification),
			log: message => deps.log(message, 'warn'),
		});
		this.onDidChange(() => {
			this.updates.clear();
			this.loader?.clear();
			this.loadedChildren.clear();
		});
	}

	override async updateContext(ctx: LaunchContext): Promise<void> {
		this.launchContext = ctx;
		await super.updateContext(ctx);
	}

	override async createSession(options: CreateSessionOptions): Promise<AgentSession> {
		await this.installPlugins(options.plugins);
		return this.opening(await super.createSession(options), options);
	}

	override async resumeSession(sessionId: string, options: CreateSessionOptions): Promise<AgentSession> {
		await this.installPlugins(options.plugins);
		return this.opening(await super.resumeSession(sessionId, options), options);
	}

	override async forkSession(sessionId: string, options: CreateSessionOptions, point?: ForkPoint): Promise<AgentSession> {
		await this.installPlugins(options.plugins);
		return this.opening(await super.forkSession(sessionId, options, point), options);
	}

	private opening(session: AgentSession, options: CreateSessionOptions): AgentSession {
		this.opened.set(session.sessionId, { cwd: options.cwd, mcpServers: options.mcpServers });
		return session;
	}

	/** A call that started a subagent completes when the subagent stops, or, at the latest, when the turn ends. */
	override async prompt(sessionId: string, blocks: readonly AcpContentBlock[], handlers: PromptHandlers): Promise<PromptResult> {
		try {
			return await super.prompt(sessionId, blocks, handlers);
		} finally {
			for (const update of this.loader?.settle(sessionId) ?? []) {
				handlers.onUpdate?.(update as unknown as AcpSessionUpdate);
			}
		}
	}

	/** Also cancels the subagents the session started that the loader follows; best effort. */
	override cancel(sessionId: string): void {
		super.cancel(sessionId);
		for (const child of this.updates.childrenOf(sessionId)) {
			if (this.loadedChildren.has(child)) {
				super.cancel(child);
			}
		}
	}

	/**
	 * Gives an agent that takes no plugins with a session the session's plugins before it opens one. A running
	 * agent read them when it started, so it is stopped once nothing uses it, and the session starts it again;
	 * one still busy takes them at its next start.
	 */
	private async installPlugins(plugins: readonly string[] | undefined): Promise<void> {
		const install = pluginInstallerOf(this.nativeAdapter);
		if (!install || plugins === undefined) {
			return;
		}
		if (install(this.launchContext, plugins) && this.isRunning) {
			await this.stopWhenIdle();
		}
	}

	onTitle(listener: (sessionId: string, title: string) => void): () => void {
		this.titleListeners.add(listener);
		return () => { this.titleListeners.delete(listener); };
	}

	protected override handleNotification(method: string, params: unknown): void {
		if (method === 'session/update' && typeof params === 'object' && params !== null && 'sessionId' in params && typeof params.sessionId === 'string' && 'update' in params && typeof params.update === 'object' && params.update !== null) {
			// Agents often name a session after its turn has ended, when no turn is listening for its updates.
			const update = params.update as Record<string, unknown>;
			if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim() !== '') {
				for (const listener of [...this.titleListeners]) {
					listener(params.sessionId, update.title.trim());
				}
			}
			const toolUpdate = nativeToolUpdateOf(this.nativeAdapter, params.update as Record<string, unknown>);
			if (this.loader && !this.loader.accept(params.sessionId, toolUpdate)) {
				return;
			}
			this.deliver({ sessionId: params.sessionId, update: toolUpdate });
			return;
		}
		super.handleNotification(method, params);
	}

	/** Routes an update of a session or of one of its children to the turn listening for it. */
	private deliver(notification: { sessionId: string; update: Record<string, unknown> }): void {
		for (const routed of this.updates.route(notification)) {
			super.handleNotification('session/update', routed);
		}
	}

	protected override handlePermissionRequest(params: unknown): Promise<unknown> {
		return super.handlePermissionRequest(this.updates.permission((params ?? {}) as { sessionId?: string; toolCall?: Record<string, unknown> }));
	}

	override async closeSession(sessionId: string): Promise<void> {
		this.loader?.settle(sessionId);
		this.opened.delete(sessionId);
		for (const child of this.updates.childrenOf(sessionId)) {
			this.loadedChildren.delete(child);
		}
		this.updates.forget(sessionId);
		await super.closeSession(sessionId);
	}
}
