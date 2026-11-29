/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { ServerMigrationContext } from './context';

/** The server migrations, in id order. */
export const SERVER_MIGRATIONS: readonly Migration<ServerMigrationContext>[] = [];
