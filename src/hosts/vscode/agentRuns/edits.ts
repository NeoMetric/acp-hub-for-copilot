/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunEditWire } from '../../http/wire';

/** What applying an edit needs from the editor; the handler binds it. */
export interface EditPorts {
	/** The file's text, or `null` when it does not exist. */
	read(path: string): Promise<string | null>;
	/** Writes the file, or deletes it when `text` is `null`. */
	write(path: string, text: string | null): Promise<void>;
	/** Runs `change` as an edit the editor tracks for Keep and Undo; resolves to the id the editor gave the edit, when it gave one. */
	externalEdit(path: string, change: () => Promise<void>): Promise<string | undefined>;
}

/**
 * Applies the edits an agent made, one at a time in arrival order. The agent has already written
 * each file, so the file is put back to what it held before, and the agent's version is written
 * again inside the editor's tracked edit, which gives Keep and Undo.
 */
export class EditApplier {

	private tail: Promise<void> = Promise.resolve();

	/** `onApplied` is told the id of each edit the editor tracked. */
	constructor(
		private readonly ports: EditPorts,
		private readonly log: (message: string) => void,
		private readonly onApplied?: (toolCallId: string, path: string, editId: string) => void,
	) { }

	/** Queues an edit. */
	apply(edit: RunEditWire): void {
		this.tail = this.tail.then(() => this.run(edit));
	}

	/** Settles once every queued edit is applied; never rejects. */
	async idle(): Promise<void> {
		for (let tail = this.tail; ; tail = this.tail) {
			await tail;
			if (tail === this.tail) {
				return;
			}
		}
	}

	/** A failure is logged and leaves the file at the agent's version. */
	private async run(edit: RunEditWire): Promise<void> {
		try {
			if (await this.ports.read(edit.path) !== edit.before) {
				await this.ports.write(edit.path, edit.before);
			}
			const editId = await this.ports.externalEdit(edit.path, () => this.ports.write(edit.path, edit.after));
			if (editId !== undefined) {
				this.onApplied?.(edit.toolCallId, edit.path, editId);
			}
		} catch (error) {
			this.log(`Could not apply an edit of ${edit.path}: ${error instanceof Error ? error.message : String(error)}`);
			try {
				await this.ports.write(edit.path, edit.after);
			} catch (writeError) {
				this.log(`Could not restore ${edit.path}: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
			}
		}
	}
}
