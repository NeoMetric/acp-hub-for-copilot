/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** What a store migration may touch: the shared config and state, and the log. */
export interface StoreMigrationContext {
	/** Config keys are without the `acpHub.` prefix, as the host's settings read them. */
	readonly config: {
		get<T>(key: string): T | undefined;
		set(key: string, value: unknown): Promise<void>;
	};
	readonly state: {
		get<T>(key: string): T | undefined;
		update(key: string, value: unknown): Promise<void>;
		keys(): readonly string[];
	};
	log(message: string, level?: 'debug' | 'info' | 'warn' | 'error'): void;
}
