/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Migration } from '../../src/core/migrations';
import type { StoreMigrationContext } from './context';
import savedSessionsV2 from './2026-11-08-saved-sessions-v2';
import accountRecordsForward from './2026-11-29-account-records-forward';
import primaryAccounts from './2026-11-29-primary-accounts';
import providerRecordsForward from './2026-11-29-provider-records-forward';

/** The store migrations, in id order. */
export const STORE_MIGRATIONS: readonly Migration<StoreMigrationContext>[] = [
	savedSessionsV2,
	accountRecordsForward,
	primaryAccounts,
	providerRecordsForward,
];
