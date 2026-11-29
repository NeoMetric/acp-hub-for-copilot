/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { Migration } from '../../src/core/migrations';
import type { VscodeMigrationContext } from './context';
import sharedStore from './2026-11-09-shared-store';
import agentInstalls from './2026-11-10-agent-installs';
import userSettings from './2026-11-11-user-settings';
import legacyProviderEntry from './2026-11-12-legacy-provider-entry';

/** The VS Code migrations, in id order. */
export const VSCODE_MIGRATIONS: readonly Migration<VscodeMigrationContext>[] = [
	sharedStore,
	agentInstalls,
	userSettings,
	legacyProviderEntry,
];
