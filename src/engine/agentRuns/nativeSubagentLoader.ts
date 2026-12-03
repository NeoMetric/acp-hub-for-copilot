/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { FoundSubagent, NativeSubagents } from '../../adapters/native/hooks';

interface Notification {
	sessionId: string;
	update: Record<string, unknown>;
}

export interface SubagentLoaderDeps {
	subagents: NativeSubagents;
	/** `session/load`s the child with its parent's cwd and MCP servers; resolves to the load result's configOptions. */
	load(childId: string, parentSessionId: string): Promise<readonly unknown[]>;
	adopt(childId: string, parentSessionId: string, callId: string): void;
	/** Routes a notification as if the agent had sent it. */
	deliver(notification: Notification): void;
	log(message: string): void;
	/** How long a child stays silent before it is asked whether it has stopped. */
	quietMs?: number;
}

/** The completion of a call that started a subagent, held until the subagent stops. */
interface Held {
	parent: string;
	callId: string;
	update: Record<string, unknown>;
}

interface LoadedChild {
	held: Held;
	loaded: boolean;
	buffer: Record<string, unknown>[];
	timer?: ReturnType<typeof setTimeout>;
}

/**
 * Follows the subagents an agent starts with its own tool but names nowhere on ACP. The call's completion is
 * held while the child is found and loaded, so the call lasts as long as the child's work, as other subagents' do.
 */
export class NativeSubagentLoader {
	private readonly held = new Set<Held>();
	private readonly children = new Map<string, LoadedChild>();
	private readonly claimed = new Set<string>();
	private readonly quietMs: number;

	constructor(private readonly deps: SubagentLoaderDeps) {
		this.quietMs = deps.quietMs ?? 1500;
	}

	/** Sees each update before it is routed; false when the loader keeps it, to deliver later. */
	accept(sessionId: string, update: Record<string, unknown>): boolean {
		const child = this.children.get(sessionId);
		if (child) {
			if (!child.loaded) {
				child.buffer.push(update);
				return false;
			}
			if (this.held.has(child.held)) {
				this.arm(sessionId, child);
			}
			return true;
		}
		const lookup = this.deps.subagents.childOf(sessionId, update, this.claimed);
		if (!lookup) {
			return true;
		}
		const held: Held = { parent: sessionId, callId: String(update.toolCallId), update };
		this.held.add(held);
		this.follow(held, lookup);
		return false;
	}

	/** Removes and returns the completions still held for calls of a parent session. */
	settle(parentSessionId: string): Record<string, unknown>[] {
		const settled: Record<string, unknown>[] = [];
		for (const held of this.held) {
			if (held.parent === parentSessionId) {
				this.held.delete(held);
				settled.push(held.update);
			}
		}
		for (const child of this.children.values()) {
			if (child.held.parent === parentSessionId) {
				clearTimeout(child.timer);
				child.timer = undefined;
			}
		}
		return settled;
	}

	clear(): void {
		for (const child of this.children.values()) {
			clearTimeout(child.timer);
		}
		this.children.clear();
		this.held.clear();
		this.claimed.clear();
	}

	private follow(held: Held, lookup: Promise<FoundSubagent | undefined>): void {
		lookup.then(
			found => {
				if (!this.held.has(held)) {
					return;
				}
				if (!found) {
					this.release(held);
					return;
				}
				if (this.claimed.has(found.sessionId)) {
					// Another call with the same arguments took this child while both were looked up; look again.
					const again = this.deps.subagents.childOf(held.parent, held.update, this.claimed);
					if (again) {
						this.follow(held, again);
					} else {
						this.release(held);
					}
					return;
				}
				this.start(held, found);
			},
			() => this.release(held),
		);
	}

	private start(held: Held, found: FoundSubagent): void {
		const childId = found.sessionId;
		this.claimed.add(childId);
		const child: LoadedChild = { held, loaded: false, buffer: [] };
		this.children.set(childId, child);
		this.deps.adopt(childId, held.parent, held.callId);
		const subagent = { ...(found.name === undefined ? {} : { name: found.name }), ...(found.task === undefined ? {} : { task: found.task }) };
		this.deps.deliver({ sessionId: held.parent, update: { sessionUpdate: 'tool_call_update', toolCallId: held.callId, subagent } });
		this.deps.load(childId, held.parent).then(
			configOptions => {
				this.deps.deliver({ sessionId: childId, update: { sessionUpdate: 'config_option_update', configOptions } });
				this.flush(childId, child);
				if (this.held.has(held)) {
					this.arm(childId, child);
				}
			},
			error => {
				this.deps.log(`could not load subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`);
				this.flush(childId, child);
				this.release(held);
			},
		);
	}

	private flush(childId: string, child: LoadedChild): void {
		child.loaded = true;
		for (const update of child.buffer.splice(0)) {
			this.deps.deliver({ sessionId: childId, update });
		}
	}

	/** (Re)starts the wait for a child to go quiet, after which it is asked whether it has stopped. */
	private arm(childId: string, child: LoadedChild): void {
		clearTimeout(child.timer);
		child.timer = setTimeout(() => {
			child.timer = undefined;
			this.deps.subagents.stopped(childId).then(
				stopped => {
					if (!this.held.has(child.held) || child.timer !== undefined) {
						return;
					}
					if (stopped) {
						this.release(child.held);
					} else {
						this.arm(childId, child);
					}
				},
				() => {
					if (this.held.has(child.held) && child.timer === undefined) {
						this.arm(childId, child);
					}
				},
			);
		}, this.quietMs);
	}

	/** Delivers a held completion; at most once, and never after `settle` took it. */
	private release(held: Held): void {
		if (this.held.delete(held)) {
			this.deps.deliver({ sessionId: held.parent, update: held.update });
		}
	}
}
