/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The tools of VS Code and Copilot that change nothing, by the name the model
 * calls them. VS Code knows which tools only read but does not hand that to a
 * language model provider: a request's tools carry a name, a description and a
 * schema alone. The list follows what Claude Code runs side by side of its own
 * tools (reading, listing and searching files, fetching the web, reading the
 * output of a shell or an agent) and the agent host tools VS Code marks
 * read-only itself. A tool missing from it is only run on its own, so the list
 * leaves out anything that writes, runs a command, asks the user or drives a page.
 *
 * Sub-agents are the one exception: they may write, but Claude Code runs its
 * own side by side, and each works in a context of its own.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	// The Copilot SDK of the agent host.
	'view', 'grep', 'glob', 'rg', 'lsp', 'web_fetch', 'web_search', 'fetch_copilot_cli_documentation',
	'semantic_search', 'search_code_subagent', 'read_powershell', 'list_powershell', 'read_agent', 'list_agents',
	// The agent host's own tools that VS Code marks read-only, and the reads beside them.
	'get_current_session', 'get_session_context', 'list_sessions', 'listComments', 'list_artifacts_and_references',
	'get_artifact_status', 'list_canvas_capabilities', 'read_resource',
	// Copilot Chat.
	'read_file', 'view_image', 'list_dir', 'file_search', 'grep_search', 'search_workspace_symbols', 'get_errors',
	'get_changed_files', 'read_project_structure', 'copilot_getNotebookSummary', 'read_notebook_cell_output',
	'fetch_webpage', 'test_search', 'github_repo', 'github_text_search', 'get_vscode_api', 'get_terminal_output',
	'terminal_last_command', 'terminal_selection', 'get_task_output', 'search_subagent', 'explore_subagent', 'tool_search',
	// Sub-agents of either, as Claude Code runs its own.
	'task', 'runSubagent', 'execution_subagent',
]);

/** The names of the offered tools that only read, in the order they were offered. */
export function readOnlyToolsOf(tools: readonly { readonly name: string }[]): string[] {
	return tools.filter(tool => READ_ONLY_TOOLS.has(tool.name)).map(tool => tool.name);
}
