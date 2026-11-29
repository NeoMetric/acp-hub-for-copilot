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
		let text: string;
		try {
			text = fs.readFileSync(file, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return;
			}
			throw error;
		}
		const config = parse(file, text);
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

function parse(file: string, text: string): JsonObject {
	try {
		// Windows tools often save JSON with a byte order mark, which JSON.parse refuses; the rewrite drops it.
		const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
		if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
			return parsed as JsonObject;
		}
	} catch {
		// Reported below, with the file's name.
	}
	throw new Error(`${file} is not a JSON object, so it was left as it is; fix or remove it and sync again.`);
}

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? [...value] : [];
}

export default migration;
