/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { StoreMigrationContext } from './context';

/** The store migrations, in id order. */
export const STORE_MIGRATIONS: readonly Migration<StoreMigrationContext>[] = [];
