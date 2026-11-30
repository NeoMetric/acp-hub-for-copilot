/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolCategoryWire } from '../../http/wire';

const TABLE: ReadonlyArray<readonly [ToolCategoryWire, readonly string[]]> = [
	['execute', ['get_terminal_output', 'kill_terminal', 'terminal_last_command', 'terminal_selection', 'run_task', 'get_task_output', 'create_and_run_task', 'runTests']],
	['read', ['read_file', 'read_page', 'screenshot_page', 'testFailure']],
	['search', ['file_search', 'grep_search', 'semantic_search', 'vscode_listCodeUsages']],
	['edit', ['create_file', 'replace_string_in_file', 'insert_edit_into_file', 'vscode_renameSymbol']],
	['fetch', ['fetch_webpage', 'open_browser_page', 'navigate_page']],
	['subagent', ['runSubagent']],
];

/** Tools whose result is known only once the client has run them in a terminal it shows. */
const LIVE = new Set(['run_in_terminal', 'send_to_terminal']);

/** The category of one of the editor's tools, by name; a tool it does not know is `other`. */
export function categoryOf(tool: { name: string; tags: readonly string[] }): { category: ToolCategoryWire; liveExecute?: boolean } {
	if (LIVE.has(tool.name)) {
		return { category: 'execute', liveExecute: true };
	}
	const entry = TABLE.find(([, names]) => names.includes(tool.name));
	return { category: entry ? entry[0] : 'other' };
}
