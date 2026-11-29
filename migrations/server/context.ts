/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { StoreMigrationContext } from '../store/context';

/** What a server migration may touch: the store, and the files under the store root. */
export interface ServerMigrationContext extends StoreMigrationContext {
	/** The store root the server owns. */
	readonly root: string;
	readonly agentTypes: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly homedir: string;
	readonly platform: NodeJS.Platform;
	/** Stops agent processes left running from the given registry folder; returns the pids it signalled. */
	stopLeftovers(registryDir: string): number[];
}
