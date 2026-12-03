/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { nativeToolUpdateOf } from '../../adapters/native';
import type { AgentAdapter, LaunchContext } from '../../core/adapter';
import { AgentClient, type AgentClientDeps } from '../acp/agentClient';
import { NativeSessionUpdates } from './nativeSessionUpdates';

/** The AHP transport adds native child-session routing; the chat-completions transport stays untouched. */
export class NativeClient extends AgentClient {
	private readonly updates = new NativeSessionUpdates();
	private readonly titleListeners = new Set<(sessionId: string, title: string) => void>();

	constructor(private readonly nativeAdapter: AgentAdapter, ctx: LaunchContext, deps: AgentClientDeps) {
		super(nativeAdapter, ctx, deps);
		this.onDidChange(() => this.updates.clear());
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
			for (const notification of this.updates.route({ sessionId: params.sessionId, update: nativeToolUpdateOf(this.nativeAdapter, params.update as Record<string, unknown>) })) {
				super.handleNotification(method, notification);
			}
			return;
		}
		super.handleNotification(method, params);
	}

	protected override handlePermissionRequest(params: unknown): Promise<unknown> {
		return super.handlePermissionRequest(this.updates.permission((params ?? {}) as { sessionId?: string; toolCall?: Record<string, unknown> }));
	}

	override async closeSession(sessionId: string): Promise<void> {
		this.updates.forget(sessionId);
		await super.closeSession(sessionId);
	}
}
