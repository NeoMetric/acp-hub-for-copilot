/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef, ToolResult } from '../model/chat';
import type { SubagentModel } from './subagentTools';

/** What a group is told about the run it may offer tools to. */
export interface HubToolOffer {
	readonly depth: number;
	readonly agentKey: string;
	readonly nativeSubagents: boolean;
	readonly models: ReadonlyArray<SubagentModel>;
}

/** The run and turn a hub tool call belongs to. */
export interface HubToolCall {
	readonly runId: string;
	readonly model: string;
	readonly depth: number;
	readonly toolCallId?: string;
	readonly signal: AbortSignal;
	/** Asks the user to allow or deny; resolves `true` only for allow. */
	confirm(title: string, detail: string): Promise<boolean>;
}

/** A set of tools the hub gives every run's agent, which an account may switch off unless it is required. */
export interface HubToolGroup {
	readonly id: string;
	readonly label: string;
	readonly required: boolean;
	/** Every tool name the group may offer, for the Settings page. */
	readonly names: readonly string[];
	/** Tools that ask the user themselves through `HubToolCall.confirm`. */
	readonly confirms?: readonly string[];
	toolsFor(offer: HubToolOffer): readonly ToolDef[];
	call(name: string, input: unknown, call: HubToolCall): Promise<ToolResult>;
}

/** The hub tool groups in registration order. */
export class HubToolGroups {

	private readonly groups: HubToolGroup[] = [];
	private readonly listeners = new Set<() => void>();

	/** Adds a group; throws on a duplicate id or a tool name another group has. Returns the remover. */
	register(group: HubToolGroup): () => void {
		if (this.groups.some(existing => existing.id === group.id)) {
			throw new Error(`A hub tool group "${group.id}" is already registered.`);
		}
		for (const name of group.names) {
			const owner = this.groups.find(existing => existing.names.includes(name));
			if (owner) {
				throw new Error(`The hub tool "${name}" belongs to the group "${owner.id}" already.`);
			}
		}
		this.groups.push(group);
		this.changed();
		return () => {
			const index = this.groups.indexOf(group);
			if (index >= 0) {
				this.groups.splice(index, 1);
				this.changed();
			}
		};
	}

	list(): readonly HubToolGroup[] {
		return [...this.groups];
	}

	onDidChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private changed(): void {
		for (const listener of [...this.listeners]) {
			listener();
		}
	}
}
