/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import { accountFolders } from './2026-11-29-account-folders';
import type { ServerMigrationContext } from './context';

/** The server migrations, in id order. */
export const SERVER_MIGRATIONS: readonly Migration<ServerMigrationContext>[] = [accountFolders];
