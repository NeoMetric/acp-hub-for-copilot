/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest';
import { McpBridge, type McpServerEndpoint, type McpToolExecutor } from '../../../src/engine/mcp/bridge';
import type { ToolDef } from '../../../src/engine/model/chat';

const NO_LOG = (): void => undefined;

const longSchema = { type: 'object', properties: { command: { type: 'string', description: 'x'.repeat(5_000) } }, required: ['command'] };
const tools: ToolDef[] = [
	{ name: 'run_shell', description: 'Runs a shell command. Use it for builds and tests.', inputSchema: longSchema },
	{ name: 'read_file', description: 'Reads a file.\nSecond line.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

let bridge: McpBridge | undefined;
afterEach(() => {
	bridge?.dispose();
	bridge = undefined;
});

async function rpc(endpoint: McpServerEndpoint, method: string, params?: unknown): Promise<any> {
	const response = await fetch(endpoint.url, {
		method: 'POST',
		headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	return (await response.json()).result;
}

async function deferredSession(execute: McpToolExecutor = async () => undefined, maxResultChars?: number): Promise<McpServerEndpoint> {
	bridge = new McpBridge(NO_LOG, 60_000);
	return bridge.registerSession(tools, execute, { deferTools: true, maxResultChars });
}

describe('a session that defers its tools', () => {
	it('lists only describe_tools and call_tool, naming every tool in the description', async () => {
		const endpoint = await deferredSession();

		const { tools: listed } = await rpc(endpoint, 'tools/list');

		expect(listed.map((tool: ToolDef) => tool.name)).toEqual(['call_tool', 'describe_tools']);
		const describeTools = listed.find((tool: ToolDef) => tool.name === 'describe_tools');
		expect(describeTools.description).toContain('- read_file: Reads a file.');
		expect(describeTools.description).toContain('- run_shell: Runs a shell command.');
		expect(describeTools.description).not.toContain('Second line');
	});

	it('describes a tool with its whole schema, past the result limit', async () => {
		const endpoint = await deferredSession(undefined, 1_000);

		const result = await rpc(endpoint, 'tools/call', { name: 'describe_tools', arguments: { names: ['run_shell', 'missing'] } });

		expect(result.isError).toBeUndefined();
		const described = JSON.parse(result.content[0].text);
		expect(described[0]).toEqual({ name: 'run_shell', description: tools[0].description, inputSchema: longSchema });
		expect(described[1]).toEqual({ name: 'missing', error: 'No tool of this name is available.' });
	});

	it('leaves the tools that would take an answer past the result limit to another call', async () => {
		const endpoint = await deferredSession(undefined, 1_000);

		const result = await rpc(endpoint, 'tools/call', { name: 'describe_tools', arguments: { names: ['read_file', 'run_shell', 'missing'] } });

		const described = JSON.parse(result.content[0].text);
		expect(described.map((entry: { name: string }) => entry.name)).toEqual(['read_file', 'run_shell', 'missing']);
		expect(described[0].inputSchema).toEqual(tools[1].inputSchema);
		expect(described[1]).toEqual({ name: 'run_shell', note: 'Not described here, to keep this answer short. Describe it in a call of its own.' });
		expect(described[2]).toEqual({ name: 'missing', error: 'No tool of this name is available.' });
	});

	it('runs a tool through call_tool under its own name', async () => {
		const calls: Array<{ name: string; input: unknown }> = [];
		const endpoint = await deferredSession(async (name, input) => {
			calls.push({ name, input });
			return { content: ['done'] };
		});

		const result = await rpc(endpoint, 'tools/call', { name: 'call_tool', arguments: { name: 'read_file', arguments: { path: 'a.txt' } } });

		expect(calls).toEqual([{ name: 'read_file', input: { path: 'a.txt' } }]);
		expect(result.content).toEqual([{ type: 'text', text: 'done' }]);
	});

	it('refuses call_tool for a tool the session does not offer', async () => {
		const calls: string[] = [];
		const endpoint = await deferredSession(async name => {
			calls.push(name);
			return { content: [] };
		});

		const result = await rpc(endpoint, 'tools/call', { name: 'call_tool', arguments: { name: 'delete_everything', arguments: {} } });

		expect(calls).toEqual([]);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toBe('Tool delete_everything is not available in this session.');
	});
});

describe('a session that lists its tools directly', () => {
	it('lists every tool by name', async () => {
		bridge = new McpBridge(NO_LOG, 60_000);
		const endpoint = await bridge.registerSession(tools, async () => undefined);

		const { tools: listed } = await rpc(endpoint, 'tools/list');

		expect(listed.map((tool: ToolDef) => tool.name)).toEqual(['read_file', 'run_shell']);
	});

	it('marks a read-only tool with readOnlyHint, so an agent may run it alongside others', async () => {
		bridge = new McpBridge(NO_LOG, 60_000);
		const endpoint = await bridge.registerSession([{ ...tools[1], readOnly: true }, tools[0]], async () => undefined);

		const { tools: listed } = await rpc(endpoint, 'tools/list');

		expect(listed.map((tool: { name: string; annotations?: unknown }) => [tool.name, tool.annotations])).toEqual([
			['read_file', { readOnlyHint: true }],
			['run_shell', undefined],
		]);
	});
});
