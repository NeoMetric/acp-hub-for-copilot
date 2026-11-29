/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { Migration } from '../../src/core/migrations';
import type { VscodeMigrationContext } from './context';

/** The key the released extension set when it had copied the settings; a store that has it is not copied again. */
const OLD_MARKER = 'acpHub.settingsMigrated';

/** The transcript settings the released extension contributed, which apply to every agent. */
const RESUME_SECTIONS = ['resume.transcriptDetail', 'resume.transcriptMaxCharacters', 'resume.transcriptMaxToolResultCharacters'];

/**
 * Carries the settings the released extension read from the user's own settings
 * (`acpHub.agents.<id>.*` and `acpHub.resume.*`) into the store's config, so an
 * upgrade does not reset them: an agent the user switched off stays off instead
 * of starting with the window. A value the config already has wins, since the
 * server may have written it last, and a setting the released extension never
 * had is left alone. A failed copy throws after the loop, so the next
 * activation tries again. The keys it found are named once in the log, since
 * their values stay in `settings.json` and are no longer read from there.
 */
const migration: Migration<VscodeMigrationContext> = {
	id: '2026-11-11-user-settings',
	description: 'carry the settings saved in the user\'s own settings into the shared config',
	async up(context) {
		if (context.state.get<boolean>(OLD_MARKER) === true) {
			return;
		}
		const sections = [
			...Object.entries(context.agentSettingKeys).flatMap(([id, keys]) => ['enabled', ...keys].map(key => `agents.${id}.${key}`)),
			...RESUME_SECTIONS,
		];
		let copied = 0;
		let failed = 0;
		let firstError: unknown;
		const present: string[] = [];
		for (const section of sections) {
			try {
				const value = context.savedSetting(section);
				if (value === undefined || value === null) {
					continue;
				}
				present.push(`acpHub.${section}`);
				if (context.config.get(section) !== undefined) {
					continue;
				}
				await context.config.set(section, value);
				copied += 1;
			} catch (error) {
				failed += 1;
				firstError ??= error;
				context.log(`Could not carry the setting acpHub.${section} into the shared store: ${messageOf(error)}`, 'warn');
			}
		}
		if (copied > 0) {
			context.log(`Carried ${copied} ${copied === 1 ? 'setting' : 'settings'} of the previous version into the shared store.`);
		}
		// The values stay in settings.json and are no longer read from there, so the one run that could tell the user says so.
		// It says so whether or not a copy landed: the line describes settings.json, and a failed copy is retried next time.
		if (present.length > 0) {
			const named = present.slice(0, 5).join(', ');
			const rest = present.length - 5;
			context.log(`settings.json still sets ${present.length} ACP Hub setting${present.length === 1 ? '' : 's'} the hub reads from its own store now (${named}${rest > 0 ? `, and ${rest} more` : ''}); set ${present.length === 1 ? 'it' : 'them'} from the ACP Hub sidebar.`);
		}
		if (failed > 0) {
			throw firstError instanceof Error ? firstError : new Error(String(firstError));
		}
	},
};

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default migration;
