/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import providersJson from '../../../registry/providers.json';
import type { ConfigReader } from '../../core/settings';
import { providerDisplayName } from '../../core/vendors';

/** A key-based provider the store's config.json lists, with the picker group the server names it under. */
export interface StoredProvider {
	readonly id: string;
	readonly vendor: string;
}

const TYPES = (providersJson as { providers: Array<{ type: string; displayName: string }> }).providers;

/**
 * The providers config.json lists, read without the server's adapters so a
 * window knows their groups before the server answers. The server validates
 * the records; an entry this cannot read is left to the server's state.
 */
export function storedProviders(config: ConfigReader): StoredProvider[] {
	const stored = config.get<unknown>('providerAccounts');
	if (!Array.isArray(stored)) {
		return [];
	}
	return stored.flatMap(entry => {
		const record = entry as { id?: unknown; type?: unknown; label?: unknown } | null;
		const type = TYPES.find(candidate => candidate.type === record?.type);
		if (!type || typeof record?.id !== 'string' || typeof record.label !== 'string') {
			return [];
		}
		return [{ id: record.id, vendor: providerDisplayName(type.displayName, record.label) }];
	});
}
