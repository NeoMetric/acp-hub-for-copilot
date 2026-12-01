/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
const KEY = 'acpHub.agentRuns.items';

/** One chat of the ACP Hub session type, and the runs that carried it. */
export interface RunItem {
	readonly resource: string;
	label: string;
	preset?: string;
	agent?: string;
	runs: string[];
	created: number;
	/** The edits the agent made, by tool call id, with the id the editor gave each for Keep and Undo. */
	edits?: Record<string, Array<{ path: string; editId: string }>>;
}

/** The slice of a VS Code memento the store needs. */
export interface ItemState {
	get<T>(key: string, fallback: T): T;
	update(key: string, value: unknown): Thenable<void>;
}

/** The chats of the ACP Hub session type, kept in the extension's global state. */
export class RunItemStore {

	constructor(private readonly state: ItemState) { }

	list(): RunItem[] {
		return this.state.get<RunItem[]>(KEY, []);
	}

	get(resource: string): RunItem | undefined {
		return this.list().find(item => item.resource === resource);
	}

	async add(item: RunItem): Promise<void> {
		await this.state.update(KEY, [...this.list().filter(existing => existing.resource !== item.resource), item]);
	}

	async update(resource: string, change: Partial<RunItem>): Promise<void> {
		await this.state.update(KEY, this.list().map(item => item.resource === resource ? { ...item, ...change, resource } : item));
	}

	async appendRun(resource: string, runId: string): Promise<void> {
		const item = this.get(resource);
		if (item) {
			await this.update(resource, { runs: [...item.runs, runId] });
		}
	}

	async addEdit(resource: string, toolCallId: string, path: string, editId: string): Promise<void> {
		const item = this.get(resource);
		if (item) {
			const edits = item.edits ?? {};
			await this.update(resource, { edits: { ...edits, [toolCallId]: [...(edits[toolCallId] ?? []), { path, editId }] } });
		}
	}
}
