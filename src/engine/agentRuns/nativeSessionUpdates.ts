/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

interface Notification {
	sessionId: string;
	update: Record<string, unknown>;
}

interface Child {
	root: string;
	parent: string;
	callId: string;
}

/** Routes ACP child sessions through the parent turn, with a tool call lasting for the child's whole turn. */
export class NativeSessionUpdates {
	private readonly children = new Map<string, Child>();

	route(notification: Notification): Notification[] {
		const { sessionId, update } = notification;
		const kind = update.sessionUpdate;
		const unified = kind === 'subagent_update';
		const childId = unified ? update.sessionId : update.subagentSessionId;
		const state = unified && typeof update.state === 'object' && update.state !== null ? (update.state as Record<string, unknown>).state : update.state;
		if ((unified || kind === '_subagent_update' || kind === 'subagent_spawned' || kind === 'subagent_state_update') && typeof childId === 'string') {
			const ended = state === 'idle' || state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'disconnected';
			if (ended) {
				const child = this.children.get(childId);
				return child ? this.routed(child.parent, { sessionUpdate: 'tool_call_update', toolCallId: child.callId, status: state === 'completed' || state === 'idle' ? 'completed' : 'failed' }) : [];
			}
			if (this.children.has(childId)) {
				return [];
			}
			const child: Child = { root: this.children.get(sessionId)?.root ?? sessionId, parent: sessionId, callId: `native-subagent:${childId}` };
			this.children.set(childId, child);
			const name = typeof update.title === 'string' ? update.title : typeof update.name === 'string' ? update.name : 'Subagent';
			const task = typeof update.task === 'string' ? update.task : typeof update.description === 'string' ? update.description : '';
			return this.routed(sessionId, {
				sessionUpdate: 'tool_call', toolCallId: child.callId, title: name, kind: 'other', status: 'in_progress',
				rawInput: { name, description: task, prompt: task }, subagent: { name },
			});
		}
		return this.routed(sessionId, update);
	}

	permission<T extends { sessionId?: string; toolCall?: Record<string, unknown> | null }>(request: T): T {
		const child = request.sessionId === undefined ? undefined : this.children.get(request.sessionId);
		return child ? { ...request, sessionId: child.root, toolCall: { ...request.toolCall, parentToolCallId: child.callId } } : request;
	}

	/** Routes a child's updates under a call the agent made itself, which already stands for the child. */
	adopt(childId: string, parentSessionId: string, callId: string): void {
		this.children.set(childId, { root: this.children.get(parentSessionId)?.root ?? parentSessionId, parent: parentSessionId, callId });
	}

	/** The children routed through a root session. */
	childrenOf(rootSessionId: string): string[] {
		return [...this.children].filter(([, child]) => child.root === rootSessionId).map(([id]) => id);
	}

	forget(sessionId: string): void {
		for (const [id, child] of this.children) {
			if (child.root === sessionId) {
				this.children.delete(id);
			}
		}
	}

	clear(): void {
		this.children.clear();
	}

	private routed(sessionId: string, update: Record<string, unknown>): Notification[] {
		const child = this.children.get(sessionId);
		return [{ sessionId: child?.root ?? sessionId, update: child ? { ...update, parentToolCallId: child.callId } : update }];
	}
}
