/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from 'vitest';
import { clientToolsOf } from '../../../src/hosts/vscode/agentRuns/handler';

function tool(name: string) {
	return { name, description: `the ${name} tool`, tags: [] as string[], inputSchema: undefined, source: undefined };
}

describe('clientToolsOf', () => {
	it('offers the enabled tools and leaves out the disabled and the dropped', () => {
		const tools = new Map([[tool('read_file'), true], [tool('off'), false], [tool('gone'), true]]);

		expect(clientToolsOf(tools, new Set(['gone'])).map(offered => offered.name)).toEqual(['read_file']);
	});

	it('never offers VS Code\'s own subagent tool, as the hub has its own task family', () => {
		const tools = new Map([[tool('runSubagent'), true], [tool('read_file'), true]]);

		expect(clientToolsOf(tools, new Set()).map(offered => offered.name)).toEqual(['read_file']);
	});

	it('gives each tool its schema and category', () => {
		const [offered] = clientToolsOf(new Map([[tool('read_file'), true]]), new Set());

		expect(offered).toMatchObject({ name: 'read_file', description: 'the read_file tool', inputSchema: { type: 'object', properties: {} }, category: expect.any(String) });
	});
});
