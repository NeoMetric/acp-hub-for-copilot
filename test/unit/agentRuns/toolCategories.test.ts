/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { categoryOf } from '../../../src/hosts/vscode/agentRuns/toolCategories';

describe('categoryOf', () => {
	it('marks the terminal tools that run live', () => {
		expect(categoryOf({ name: 'run_in_terminal', tags: [] })).toEqual({ category: 'execute', liveExecute: true });
		expect(categoryOf({ name: 'send_to_terminal', tags: [] })).toEqual({ category: 'execute', liveExecute: true });
	});

	it('knows the other categories', () => {
		expect(categoryOf({ name: 'get_terminal_output', tags: [] })).toEqual({ category: 'execute' });
		expect(categoryOf({ name: 'read_file', tags: [] })).toEqual({ category: 'read' });
		expect(categoryOf({ name: 'grep_search', tags: [] })).toEqual({ category: 'search' });
		expect(categoryOf({ name: 'replace_string_in_file', tags: [] })).toEqual({ category: 'edit' });
		expect(categoryOf({ name: 'fetch_webpage', tags: [] })).toEqual({ category: 'fetch' });
		expect(categoryOf({ name: 'runSubagent', tags: [] })).toEqual({ category: 'subagent' });
	});

	it('gives other to a tool it does not know', () => {
		expect(categoryOf({ name: 'mystery', tags: ['x'] })).toEqual({ category: 'other' });
	});
});
