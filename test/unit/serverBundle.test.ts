/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

/**
 * The tags Copilot wraps a chat in. The server bundle reads none of them: the client tidies its
 * own messages, and the server matches a chat on its own outputs. The bare names are searched,
 * so a tag spelled inside an alternation of a regular expression counts as well.
 */
const CLIENT_TAGS = [
	'userRequest', 'system_notification', 'system_reminder', 'skill-context', 'modeInstructions',
	'reminderInstructions', 'editorContext', 'toolReferences', 'notebookFormatInstructions',
	'ide_selection', 'ide_opened_file', '<instructions>', '<attachments>', '<context>',
];

describe('the server bundle', () => {
	it('names no tag of a client\'s prompt', async () => {
		const result = await build({
			entryPoints: ['src/main/server.ts'],
			bundle: true,
			platform: 'node',
			format: 'cjs',
			target: 'node20',
			write: false,
			logLevel: 'silent',
			define: { __ACP_HUB_VERSION__: '"0.0.0-test"' },
		});
		const code = result.outputFiles.map(file => file.text).join('\n');

		expect(code.length).toBeGreaterThan(100_000);
		for (const tag of CLIENT_TAGS) {
			expect(code.includes(tag), `dist/server.js would name ${tag}`).toBe(false);
		}
	});
});
