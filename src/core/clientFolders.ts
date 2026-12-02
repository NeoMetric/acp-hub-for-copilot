/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

interface Report {
	readonly folders: readonly string[];
	readonly at: number;
	readonly order: number;
}

/** The config keys a client calls its two pickers, and the values it calls their two choices. */
export interface PickerNames {
	readonly approval: { readonly key: string; readonly manual: string; readonly allowAll: string };
	readonly mode: { readonly key: string; readonly interactive: string; readonly autopilot: string };
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The picker names in `value`, or undefined unless they are all usable. */
export function pickerNamesOf(value: unknown): PickerNames | undefined {
	if (typeof value !== 'object' || value === null) {
		return undefined;
	}
	const { approval, mode } = value as { approval?: Record<string, unknown>; mode?: Record<string, unknown> };
	if (typeof approval !== 'object' || approval === null || typeof mode !== 'object' || mode === null) {
		return undefined;
	}
	const texts = [approval.key, approval.manual, approval.allowAll, mode.key, mode.interactive, mode.autopilot];
	if (!texts.every(nonEmpty)) {
		return undefined;
	}
	const [key, manual, allowAll, modeKey, interactive, autopilot] = texts as string[];
	if (key === modeKey || key === 'folder' || modeKey === 'folder' || manual === allowAll || interactive === autopilot) {
		return undefined;
	}
	return { approval: { key, manual, allowAll }, mode: { key: modeKey, interactive, autopilot } };
}

/** The folders each connected client says it has open, which a session's folder choice offers. */
export class ClientFolders {
	private readonly reports = new Map<string, Report>();
	private readonly pickers = new Map<string, { names: PickerNames; order: number }>();
	private order = 0;

	/** Replaces what a client reported; no folders forgets the client. */
	report(clientId: string, folders: readonly string[], at = Date.now()): void {
		if (folders.length === 0) {
			this.reports.delete(clientId);
			this.pickers.delete(clientId);
			return;
		}
		this.reports.set(clientId, { folders: [...folders], at, order: this.order++ });
	}

	/** Replaces the picker names a client uses; none forgets them. */
	setPickers(clientId: string, pickers: PickerNames | undefined): void {
		if (pickers) {
			this.pickers.set(clientId, { names: pickers, order: this.order++ });
		} else {
			this.pickers.delete(clientId);
		}
	}

	/** The picker names of the most recent report that has some. */
	latestPickers(): PickerNames | undefined {
		return [...this.pickers.values()].sort((a, b) => b.order - a.order)[0]?.names;
	}

	/** The reported folders, the most recent report first, without duplicates. */
	recent(): string[] {
		const reports = [...this.reports.values()].sort((a, b) => b.at - a.at || b.order - a.order);
		return [...new Set(reports.flatMap(report => report.folders))];
	}
}
