/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { PluginLoader } from '../../../src/hosts/ahp/plugins';
import { RpcError } from '../../../src/hosts/ahp/connection';
import type { AhpConnection } from '../../../src/hosts/ahp/connection';
import type { Customization } from '../../../src/hosts/ahp/protocol';

const dir = path.resolve('.superpowers/plugin-loader-test');
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const plugin = (uri: string, nonce = '1'): Customization => ({ type: 'plugin', id: uri, uri, name: uri, nonce } as unknown as Customization);

it('copies safe content and folds rules verbatim, reusing the nonce', async () => {
	const files: Record<string, string> = { 'skills/a.md': 'skill', 'agents/a.md': 'agent', 'commands/a.md': 'command', 'hooks/x.json': 'hook', '.mcp.json': '{}', 'rules/z.md': '---\nrule\n---', 'plugin.json': JSON.stringify({ name: 'n', hooks: {}, mcpServers: {} }) };
	let reads = 0;
	const conn = { request: async (method: string, params: { uri: string }) => {
		const rel = params.uri.slice('opaque:/p/'.length);
		if (method === 'resourceRead') { reads++; if (!(rel in files)) {throw new RpcError(-32008, 'missing');} return { data: files[rel], encoding: 'utf-8' }; }
		const entries = Object.keys(files).filter(k => k.startsWith(rel + '/') && !k.slice(rel.length + 1).includes('/')).map(k => ({ name: k.slice(rel.length + 1), type: 'file' }));
		if (!entries.length) {throw new RpcError(-32008, 'missing');}
		return { entries };
	} } as unknown as AhpConnection;
	const loader = new PluginLoader(dir);
	const result = await loader.load(conn, [plugin('opaque:/p')]);
	expect(result.report[0], JSON.stringify(result.report[0])).toMatchObject({ load: { kind: 'loaded' } });
	expect(result.rules).toEqual([{ id: 'opaque:/p#rules/z.md', text: '---\nrule\n---' }]);
	expect(fs.readFileSync(path.join(result.folders[0], 'skills', 'a.md'), 'utf8')).toBe('skill');
	expect(fs.readFileSync(path.join(result.folders[0], 'agents', 'a.md'), 'utf8')).toBe('agent');
	expect(fs.readFileSync(path.join(result.folders[0], 'commands', 'a.md'), 'utf8')).toBe('command');
	expect(fs.existsSync(path.join(result.folders[0], 'hooks'))).toBe(false);
	expect(fs.existsSync(path.join(result.folders[0], '.mcp.json'))).toBe(false);
	expect(JSON.parse(fs.readFileSync(path.join(result.folders[0], '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual({ name: 'n' });
	const before = reads;
	await loader.load(conn, [plugin('opaque:/p')]);
	expect(reads).toBe(before);
});


it('skips disabled entries and isolates errors from other plugins', async () => {
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (params.uri.startsWith('bad:')) { throw new Error('disconnected'); }
		if (method === 'resourceRead') { throw new RpcError(-32008, 'missing'); }
		return { entries: [] };
	} } as unknown as AhpConnection;
	const disabled = { ...plugin('off:'), enablement: [{ kind: 'session', enabled: false }] } as unknown as Customization;
	const result = await new PluginLoader(dir).load(conn, [disabled, plugin('bad:'), plugin('good:')]);
	expect(result.folders).toHaveLength(1);
	expect(result.report.map(p => (p as { load?: { kind: string } }).load?.kind)).toEqual(['error', 'loaded']);
});

it('limits files, skips unsafe paths and refetches a changed nonce', async () => {
	let requests = 0;
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (method === 'resourceRead') { requests++; return { data: 'eA==', encoding: 'base64' }; }
		return { entries: params.uri.endsWith('/skills') ? [{ name: '../escape', type: 'file' }, { name: 'C:escape', type: 'file' }, ...Array.from({ length: 501 }, (_, i) => ({ name: `${i}.md`, type: 'file' }))] : [] };
	} } as unknown as AhpConnection;
	const loader = new PluginLoader(dir);
	const first = await loader.load(conn, [plugin('opaque:/many')]);
	expect(first.report[0], JSON.stringify(first.report[0])).toMatchObject({ load: { kind: 'degraded' } });
	expect(fs.existsSync(path.join(dir, 'escape'))).toBe(false);
	expect(fs.readdirSync(path.join(first.folders[0], 'skills'))).toHaveLength(500);
	const before = requests;
	await loader.load(conn, [plugin('opaque:/many', '2')]);
	expect(requests).toBeGreaterThan(before);
});

it('folds rule files in plugin then path order and preserves frontmatter', async () => {
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (method === 'resourceList') { return { entries: params.uri.endsWith('/rules') ? [{ name: 'z.md', type: 'file' }, { name: 'a.md', type: 'file' }] : [] }; }
		return { encoding: 'utf-8', data: params.uri.includes('/rules/') ? `---\n${params.uri}\n---` : '{}' };
	} } as unknown as AhpConnection;
	const result = await new PluginLoader(dir).load(conn, [plugin('p:/one'), plugin('p:/two')]);
	expect(result.rules.map(rule => rule.id)).toEqual(['p:/one#rules/a.md', 'p:/one#rules/z.md', 'p:/two#rules/a.md', 'p:/two#rules/z.md']);
	expect(result.rules[0].text).toBe('---\np:/one/rules/a.md\n---');
});

it('reports an oversized file as degraded without copying it', async () => {
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (method === 'resourceList') { return { entries: params.uri.endsWith('/rules') ? [{ name: 'large', type: 'file' }] : [] }; }
		return { encoding: 'utf-8', data: params.uri.endsWith('/rules/large') ? 'x'.repeat(8 * 1024 * 1024 + 1) : '{}' };
	} } as unknown as AhpConnection;
	const result = await new PluginLoader(dir).load(conn, [plugin('p:/large')]);
	expect((result.report[0] as { load?: { kind: string } }).load?.kind).toBe('degraded');
	expect(result.rules).toEqual([]);
	expect(fs.existsSync(path.join(result.folders[0], 'rules', 'large'))).toBe(false);
});
