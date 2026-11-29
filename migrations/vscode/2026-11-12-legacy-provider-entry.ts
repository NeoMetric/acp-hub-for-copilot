/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Migration } from '../../src/core/migrations';
import type { VscodeMigrationContext } from './context';

/** The provider an earlier version of the extension registered in the Copilot CLI's providers file. */
const LEGACY_PROVIDER = 'acp-hub';

type JsonObject = Record<string, unknown>;

/**
 * Removes the `acp-hub` provider, and the models under it, from the Copilot
 * CLI's providers file. Every other entry stays, and the file is written the
 * way the sync writes it. A file with nothing to remove is not written.
 */
const migration: Migration<VscodeMigrationContext> = {
	id: '2026-11-12-legacy-provider-entry',
	description: 'remove the provider an earlier version registered from the Copilot providers file',
	async up(context) {
		const file = context.copilotProvidersFile;
		let config: JsonObject;
		try {
			const text = fs.readFileSync(file, 'utf8');
			// Windows tools often save JSON with a byte order mark, which JSON.parse refuses; the rewrite drops it.
			const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				throw new Error('not a JSON object');
			}
			config = parsed as JsonObject;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				// The stale entry is harmless, so a file this cannot read is left as it is rather than failing the scope.
				context.log(`Could not remove the old acp-hub entry from ${file}: ${error instanceof Error ? error.message : String(error)}; the file was left as it is.`, 'warn');
			}
			return;
		}
		const providers = arrayOf(config.providers);
		const models = arrayOf(config.models);
		const keptProviders = providers.filter(entry => String((entry as JsonObject)?.name) !== LEGACY_PROVIDER);
		const keptModels = models.filter(entry => String((entry as JsonObject)?.provider) !== LEGACY_PROVIDER);
		if (keptProviders.length === providers.length && keptModels.length === models.length) {
			return;
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${JSON.stringify({ ...config, providers: keptProviders, models: keptModels }, null, 2)}\n`, 'utf8');
	},
};

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? [...value] : [];
}

export default migration;
