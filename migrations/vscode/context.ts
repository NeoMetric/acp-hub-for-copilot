/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { StoreMigrationContext } from '../store/context';

/** What a VS Code migration may touch: the store, VS Code's own storage and the user's settings. Finalized with the moved migrations. */
export interface VscodeMigrationContext extends StoreMigrationContext {
	readonly globalStorageDir: string;
	readonly agentsRoot: string;
	readonly agentIds: readonly string[];
	/** The extension's old globalState, read-only. */
	readonly legacyState: {
		get<T>(key: string): T | undefined;
		keys(): readonly string[];
	};
	/** The value the user saved for a setting section in their own settings, if any. */
	savedSetting(section: string): unknown;
	/** The setting keys that hold each agent's configuration, by agent id. */
	readonly agentSettingKeys: Readonly<Record<string, readonly string[]>>;
	readonly copilotProvidersFile: string;
}
