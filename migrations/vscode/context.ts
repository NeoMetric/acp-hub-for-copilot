/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { StoreMigrationContext } from '../store/context';

/**
 * What a VS Code migration may touch: the store, the extension's old saved
 * state, VS Code's storage folders, the user's own settings and the Copilot
 * CLI's providers file. The extension fills it in; the migrations never reach
 * the VS Code API themselves.
 */
export interface VscodeMigrationContext extends StoreMigrationContext {
	/** The extension's own storage folder, where the earlier version installed its agents. */
	readonly globalStorageDir: string;
	/** The shared folder the agents are installed in now. */
	readonly agentsRoot: string;
	readonly agentIds: readonly string[];
	/** The extension's old saved state, read-only; absent when the host keeps none. */
	readonly legacyState: {
		get<T>(key: string): T | undefined;
		keys(): readonly string[];
	} | undefined;
	/** What the user saved for `acpHub.<section>` in their own settings, or `undefined` when they saved nothing. */
	savedSetting(section: string): unknown;
	/** The setting keys of each agent besides `enabled`, by agent id. */
	readonly agentSettingKeys: Readonly<Record<string, readonly string[]>>;
	/** The Copilot CLI's providers file. */
	readonly copilotProvidersFile: string;
}
