/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

interface Report {
	readonly folders: readonly string[];
	readonly at: number;
	readonly order: number;
}

/** The folders each connected client says it has open, which a session's folder choice offers. */
export class ClientFolders {
	private readonly reports = new Map<string, Report>();
	private order = 0;

	/** Replaces what a client reported; no folders forgets the client. */
	report(clientId: string, folders: readonly string[], at = Date.now()): void {
		if (folders.length === 0) {
			this.reports.delete(clientId);
			return;
		}
		this.reports.set(clientId, { folders: [...folders], at, order: this.order++ });
	}

	/** The reported folders, the most recent report first, without duplicates. */
	recent(): string[] {
		const reports = [...this.reports.values()].sort((a, b) => b.at - a.at || b.order - a.order);
		return [...new Set(reports.flatMap(report => report.folders))];
	}
}
