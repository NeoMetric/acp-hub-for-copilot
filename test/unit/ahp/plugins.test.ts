/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginLoader } from '../../../src/hosts/ahp/plugins';
import { RpcError } from '../../../src/hosts/ahp/connection';
import type { AhpConnection } from '../../../src/hosts/ahp/connection';
import type { Customization } from '../../../src/hosts/ahp/protocol';

let dir: string;
beforeEach(() => { fs.mkdirSync('.superpowers', { recursive: true }); dir = fs.mkdtempSync(path.resolve('.superpowers/ahp-plugins-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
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
		if (method === 'resourceRead') { requests++; return params.uri.endsWith('plugin.json') ? { data: '{}', encoding: 'utf-8' } : { data: 'eA==', encoding: 'base64' }; }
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


it('retries transient publication errors', async () => {
	const rename = fs.promises.rename.bind(fs.promises);
	let attempts = 0;
	const flakyRename: typeof fs.promises.rename = async (from, to) => {
		if (++attempts <= 2) { throw Object.assign(new Error('busy'), { code: 'EPERM' }); }
		return rename(from, to);
	};
	const conn = { request: async (method: string) => method === 'resourceRead' ? { data: '{}', encoding: 'utf-8' } : { entries: [] } } as unknown as AhpConnection;
	const result = await new PluginLoader(dir, 20_000, flakyRename).load(conn, [plugin('p:/retry')]);
	expect(result.report[0]).toMatchObject({ load: { kind: 'loaded' } });
	expect(attempts).toBe(3);
});

it('separates absent nonce from the literal none', async () => {
	const conn = { request: async (method: string) => method === 'resourceRead' ? { data: '{}', encoding: 'utf-8' } : { entries: [] } } as unknown as AhpConnection;
	const absent = { type: 'plugin', id: 'p', uri: 'p:/nonce', name: 'p' } as Customization;
	const result = await new PluginLoader(dir).load(conn, [absent, plugin('p:/nonce', 'none')]);
	expect(result.folders).toHaveLength(2);
	expect(result.folders[0]).not.toBe(result.folders[1]);
});

it('bounds an unresponsive plugin load', async () => {
	const request = vi.fn(() => new Promise(() => {}));
	const conn = { request } as unknown as AhpConnection;
	const started = Date.now();
	const result = await new PluginLoader(dir, 40).load(conn, [plugin('p:/silent')]);
	expect(Date.now() - started).toBeLessThan(1000);
	expect(request).toHaveBeenCalledTimes(1);
	expect(result.report[0]).toMatchObject({ load: { kind: 'error' } });
}, 1500);

it('respects manifest precedence and falls back to the customization name', async () => {
	const manifests: Record<string, string> = { '.claude-plugin/plugin.json': '{"name":"first"}', '.plugin/plugin.json': '{"name":"second"}', 'plugin.json': '{"name":"third"}' };
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (method === 'resourceList') { return { entries: [] }; }
		const key = params.uri.slice('p:/manifest/'.length);
		if (!(key in manifests)) { throw new RpcError(-32008, 'missing'); }
		return { data: manifests[key], encoding: 'utf-8' };
	} } as unknown as AhpConnection;
	const loader = new PluginLoader(dir);
	for (const [nonce, expected] of [['1', 'first'], ['2', 'second'], ['3', 'third'], ['4', 'p-manifest']]) {
		const result = await loader.load(conn, [plugin('p:/manifest', nonce)]);
		expect(JSON.parse(fs.readFileSync(path.join(result.folders[0], '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe(expected);
		delete manifests[['.claude-plugin/plugin.json', '.plugin/plugin.json', 'plugin.json'][Number(nonce) - 1]];
	}
});

it('limits walking to depth six and reports each child type', async () => {
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (method === 'resourceRead') { return { data: '{}', encoding: 'utf-8' }; }
		const rel = params.uri.slice('p:/depth/'.length);
		if (rel.startsWith('skills')) {
			const depth = rel.split('/').length - 1;
			return { entries: [{ name: `at${depth}`, type: 'file' }, { name: 'sub', type: 'directory' }] };
		}
		return { entries: [{ name: 'one', type: 'file' }] };
	} } as unknown as AhpConnection;
	const result = await new PluginLoader(dir).load(conn, [plugin('p:/depth')]);
	const children = (result.report[0] as unknown as { children: Array<{ type: string; id: string }> }).children;
	expect(children.map(c => c.type)).toEqual(['agent', 'prompt', 'rule']);
	const deepest = path.join(result.folders[0], 'skills', 'sub', 'sub', 'sub', 'sub', 'sub', 'sub');
	expect(fs.existsSync(path.join(deepest, 'at6'))).toBe(true);
	expect(fs.existsSync(path.join(deepest, 'sub', 'at7'))).toBe(false);
});

it('reports one skill per skill folder, named as its SKILL.md names it', async () => {
	const files: Record<string, string> = {
		'skills/brainstorm/SKILL.md': '---\nname: "brainstorming"\ndescription: Explore ideas first\n---\nbody',
		'skills/brainstorm/helper.js': 'x',
		'skills/plain/SKILL.md': 'no frontmatter',
		'skills/notes.md': 'not a skill folder',
	};
	const conn = { request: async (method: string, params: { uri: string }) => {
		const rel = params.uri.slice('opaque:/s/'.length);
		if (method === 'resourceRead') { if (!(rel in files)) { throw new RpcError(-32008, 'missing'); } return { data: files[rel], encoding: 'utf-8' }; }
		const below = Object.keys(files).filter(k => k.startsWith(rel + '/')).map(k => k.slice(rel.length + 1));
		if (!below.length) { throw new RpcError(-32008, 'missing'); }
		const names = [...new Set(below.map(k => k.split('/')[0]))];
		return { entries: names.map(name => ({ name, type: below.includes(name) ? 'file' : 'directory' })) };
	} } as unknown as AhpConnection;
	const result = await new PluginLoader(dir).load(conn, [plugin('opaque:/s')]);
	const children = (result.report[0] as unknown as { children: Array<Record<string, unknown>> }).children;
	expect(children).toEqual([
		{ type: 'skill', id: 'opaque:/s#skills/brainstorm/SKILL.md', uri: 'opaque:/s/skills/brainstorm/SKILL.md', name: 'brainstorming', description: 'Explore ideas first' },
		{ type: 'skill', id: 'opaque:/s#skills/plain/SKILL.md', uri: 'opaque:/s/skills/plain/SKILL.md', name: 'plain' },
	]);
	expect(fs.readFileSync(path.join(result.folders[0], 'skills', 'brainstorm', 'helper.js'), 'utf8')).toBe('x');
});

it('skips globally disabled plugins', async () => {
	const conn = { request: vi.fn() } as unknown as AhpConnection;
	const disabled = { ...plugin('p:/off'), enablement: [{ kind: 'global', enabled: false }] } as unknown as Customization;
	const result = await new PluginLoader(dir).load(conn, [disabled]);
	expect(result.report).toEqual([]);
	expect(conn.request).not.toHaveBeenCalled();
});


it('stops loading remaining plugins when the connection closes', async () => {
	let close: () => void = () => {};
	const request = vi.fn(() => { close(); return new Promise(() => {}); });
	const conn = { request, onClose: (listener: () => void) => { close = listener; return () => {}; } } as unknown as AhpConnection;
	const result = await new PluginLoader(dir, 500).load(conn, [plugin('p:/one'), plugin('p:/two')]);
	expect(request).toHaveBeenCalledTimes(1);
	expect(result.report.map(item => (item as { load?: { kind: string } }).load?.kind)).toEqual(['error', 'error']);
});

it('removes a partial copy after publication retries are exhausted', async () => {
	const rename: typeof fs.promises.rename = async () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
	const conn = { request: async (method: string) => method === 'resourceRead' ? { data: '{}', encoding: 'utf-8' } : { entries: [] } } as unknown as AhpConnection;
	const result = await new PluginLoader(dir, 10_000, rename).load(conn, [plugin('p:/retry-fail')]);
	expect(result.report[0]).toMatchObject({ load: { kind: 'error' } });
	const parent = path.join(dir, 'plugins', fs.readdirSync(path.join(dir, 'plugins'))[0]);
	expect(fs.readdirSync(parent)).toEqual([]);
});


it('clears an outstanding publication backoff when the load times out', async () => {
	const deadlineMs = 60_000;
	const realSetTimeout = globalThis.setTimeout;
	let fireDeadline: (() => void) | undefined;
	let backoff: ReturnType<typeof setTimeout> | undefined;
	// The deadline is captured and fired only once the 100 ms backoff timer has been scheduled.
	const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, delay?: number, ...args: unknown[]) => {
		const timer = realSetTimeout(handler, delay, ...args) as unknown as ReturnType<typeof setTimeout>;
		if (delay === deadlineMs) { fireDeadline = handler; clearTimeout(timer); }
		else if (delay === 100 && !backoff) { backoff = timer; queueMicrotask(() => fireDeadline?.()); }
		return timer;
	}) as typeof setTimeout);
	const clears = vi.spyOn(globalThis, 'clearTimeout');
	const rename: typeof fs.promises.rename = async () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
	const conn = { request: async (method: string) => method === 'resourceRead' ? { data: '{}', encoding: 'utf-8' } : { entries: [] } } as unknown as AhpConnection;
	const result = await new PluginLoader(dir, deadlineMs, rename).load(conn, [plugin('p:/backoff')]);
	expect(timers).toHaveBeenCalled();
	expect(result.report[0]).toMatchObject({ load: { kind: 'error' } });
	expect(backoff).toBeDefined();
	expect(clears).toHaveBeenCalledWith(backoff);
});

it('does not retry publication after a blocked rename fails after the deadline', async () => {
	let release!: () => void;
	let started!: () => void;
	const entered = new Promise<void>(resolve => { started = resolve; });
	const blocked = new Promise<void>(resolve => { release = resolve; });
	let attempts = 0;
	const rename: typeof fs.promises.rename = async () => {
		attempts++;
		started();
		await blocked;
		throw Object.assign(new Error('busy'), { code: 'EPERM' });
	};
	const conn = { request: async (method: string) => method === 'resourceRead' ? { data: '{}', encoding: 'utf-8' } : { entries: [] } } as unknown as AhpConnection;
	const loading = new PluginLoader(dir, 100, rename).load(conn, [plugin('p:/blocked')]);
	await entered;
	const result = await loading;
	expect(result.report[0]).toMatchObject({ load: { kind: 'error' } });
	release();
	const parent = path.join(dir, 'plugins', fs.readdirSync(path.join(dir, 'plugins'))[0]);
	await vi.waitFor(() => expect(fs.readdirSync(parent)).toEqual([]));
	expect(attempts).toBe(1);
});

it('writes a kebab-case manifest name, since agents reject names with spaces', async () => {
	const conn = { request: async (method: string, params: { uri: string }) => {
		if (method === 'resourceRead' && params.uri.endsWith('/plugin.json')) { return { data: JSON.stringify({ name: 'My Synced  Data!' }), encoding: 'utf-8' }; }
		throw new RpcError(-32008, 'missing');
	} } as unknown as AhpConnection;
	const result = await new PluginLoader(dir).load(conn, [plugin('opaque:/p')]);
	expect(JSON.parse(fs.readFileSync(path.join(result.folders[0], '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('my-synced-data');
});
