/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { VscodeMigrationContext } from './context';

/** The VS Code migrations, in id order. */
export const VSCODE_MIGRATIONS: readonly Migration<VscodeMigrationContext>[] = [];
