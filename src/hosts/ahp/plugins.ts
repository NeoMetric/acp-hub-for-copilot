/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AcpPromptSection } from '../http/wire';
import { RpcError, type AhpConnection } from './connection';
import { ROOT, type Customization } from './protocol';

export interface LoadedPlugins { folders: string[]; rules: AcpPromptSection[]; report: Customization[] }
type Plugin = Extract<Customization, { type: 'plugin' }> & { nonce?: string };
type Entry = { name: string; type: 'file' | 'directory' };
type Cached = { children: Array<{ type: string; id: string; uri: string; name: string }>; paths: string[]; warning?: string };
const roots = { skills: 'skill', agents: 'agent', commands: 'prompt', rules: 'rule' } as const;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const resource = (uri: string, relative: string): string => `${uri.replace(/\/$/, '')}/${relative.split('/').map(encodeURIComponent).join('/')}`;
const safe = (name: string): boolean => name !== '.' && name !== '..' && name.length > 0 && !/[\\/:]/.test(name) && !path.isAbsolute(name) && !path.win32.isAbsolute(name);

type Child = Cached['children'][number] & { description?: string };

/** The plain one-line values of a markdown file's frontmatter. */
function frontmatterOf(text: string): Record<string, string> {
	const fields: Record<string, string> = {};
	const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
	for (const line of block.split(/\r?\n/)) {
		const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
		const value = match?.[2].trim().replace(/^(['"])(.*)\1$/, '$2');
		// A block scalar (`|`, `>`) spans the lines below it, which this reader does not follow.
		if (match && value && !/^[|>][-+]?$/.test(value)) {
			fields[match[1]] = value;
		}
	}
	return fields;
}

/** One skill per `skills/<folder>/SKILL.md` of the copy, named as its frontmatter names it, else after its folder. */
async function skillsOf(uri: string, folder: string, paths: readonly string[]): Promise<Child[]> {
	const skills: Child[] = [];
	for (const relative of paths) {
		const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(relative);
		if (!match) { continue; }
		let fields: Record<string, string> = {};
		try { fields = frontmatterOf(await fs.readFile(path.join(folder, ...relative.split('/')), 'utf8')); } catch { /* The folder's name stands in. */ }
		skills.push({ type: 'skill', id: `${uri}#${relative}`, uri: resource(uri, relative), name: fields.name ?? match[1], ...(fields.description ? { description: fields.description } : {}) });
	}
	return skills;
}

/** A plugin name in kebab-case, since agents reject manifest names with spaces. */
function kebab(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin';
}

export class PluginLoader {
	constructor(private readonly dir: string, private readonly deadlineMs = 20_000, private readonly rename: typeof fs.rename = fs.rename) {}

	async load(conn: AhpConnection, customizations: readonly Customization[]): Promise<LoadedPlugins> {
		const result: LoadedPlugins = { folders: [], rules: [], report: [] };
		let closed = false;
		let active: AbortController | undefined;
		const unsubscribe = conn.onClose?.(() => { closed = true; active?.abort(); });
		try {
		for (const item of customizations) {
			if (item.type !== 'plugin') { continue; }
			const plugin = item as Plugin;
			if (plugin.enablement?.some(decision => (decision.kind === 'global' || decision.kind === 'session') && !decision.enabled)) { continue; }
			const controller = new AbortController();
			active = controller;
			const deadline = Date.now() + this.deadlineMs;
			const timer = setTimeout(() => controller.abort(), this.deadlineMs);
			try {
				if (closed) { throw new Error('The connection is closed.'); }
				// The `v2-` prefix retires copies written before manifest names were made kebab-case.
				const segment = plugin.nonce === undefined ? 'v2-none' : `v2-n-${hash(plugin.nonce)}`;
				const folder = path.join(this.dir, 'plugins', hash(plugin.uri), segment);
				const work = async (): Promise<{ cached: Cached; rules: AcpPromptSection[]; children: Child[] }> => {
				let cached: Cached;
				try { cached = JSON.parse(await fs.readFile(path.join(folder, '.ahp-cache.json'), 'utf8')) as Cached; }
				catch { cached = await this.copy(conn, plugin, folder, controller.signal, deadline); }
				const rules: AcpPromptSection[] = [];
				for (const relative of cached.paths.filter(p => p.startsWith('rules/')).sort()) {
					rules.push({ id: `${plugin.uri}#${relative}`, text: await fs.readFile(path.join(folder, ...relative.split('/')), 'utf8') });
				}
				// Copies made before skills were reported per folder still list each of their files as a skill.
				const children = [...await skillsOf(plugin.uri, folder, cached.paths), ...cached.children.filter(child => child.type !== 'skill')];
				return { cached, rules, children };
				};
				const { cached, rules, children } = await Promise.race([work(), new Promise<never>((_, reject) => { controller.signal.addEventListener('abort', () => reject(new Error('Plugin load deadline exceeded.')), { once: true }); })]);
				result.folders.push(folder);
				result.rules.push(...rules);
				result.report.push({ ...plugin, children, load: cached.warning ? { kind: 'degraded', message: cached.warning } : { kind: 'loaded' } } as Customization);
			} catch (error) {
				result.report.push({ ...plugin, load: { kind: 'error', message: error instanceof Error ? error.message : String(error) } } as Customization);
			} finally { clearTimeout(timer); active = undefined; }
		}
		} finally { unsubscribe?.(); }
		return result;
	}

	private async copy(conn: AhpConnection, plugin: Plugin, folder: string, signal: AbortSignal, deadline: number): Promise<Cached> {
		const parent = path.dirname(folder);
		await fs.mkdir(parent, { recursive: true });
		const temp = path.join(parent, `.partial-${randomUUID()}`);
		await fs.mkdir(temp);
		const cached: Cached = { children: [], paths: [] };
		let count = 0; let bytes = 0;
		const check = (): void => { if (signal.aborted) { throw new Error('Plugin load deadline exceeded.'); } };
		const request = async <T>(method: string, params: object): Promise<T> => {
			check();
			return new Promise<T>((resolve, reject) => {
				const abort = (): void => reject(new Error('Plugin load deadline exceeded.'));
				signal.addEventListener('abort', abort, { once: true });
				conn.request<T>(method, params, Math.max(1, deadline - Date.now())).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
			});
		};
		const read = async (relative: string): Promise<Buffer> => {
			const answer = await request<{ data: string; encoding: string }>('resourceRead', { channel: ROOT, uri: resource(plugin.uri, relative), encoding: 'base64' });
			if (typeof answer?.data !== 'string' || !['base64', 'utf-8'].includes(answer.encoding)) { throw new Error('Invalid resource response'); }
			return Buffer.from(answer.data, answer.encoding === 'base64' ? 'base64' : 'utf8');
		};
		const walk = async (relative: string, depth: number, type: string): Promise<void> => {
			if (depth > 6 || cached.warning) { return; }
			let entries: Entry[];
			try { ({ entries } = await request<{ entries: Entry[] }>('resourceList', { channel: ROOT, uri: resource(plugin.uri, relative) })); }
			catch (error) { if (error instanceof RpcError) { return; } throw error; }
			if (!Array.isArray(entries)) { throw new Error('Invalid directory response'); }
			for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
				if (!safe(entry.name) || cached.warning) { continue; }
				const child = `${relative}/${entry.name}`;
				if (entry.type === 'directory') { await walk(child, depth + 1, type); continue; }
				if (entry.type !== 'file') { continue; }
				if (count >= 500) { cached.warning = 'Plugin exceeds the file limit.'; break; }
				const data = await read(child);
				if (bytes + data.length > 8 * 1024 * 1024) { cached.warning = 'Plugin exceeds the size limit.'; break; }
				count++; bytes += data.length;
				const target = path.join(temp, ...child.split('/'));
				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.writeFile(target, data);
				cached.paths.push(child);
				if (type !== 'skill') {
					cached.children.push({ type, id: `${plugin.uri}#${child}`, uri: resource(plugin.uri, child), name: entry.name });
				}
			}
		};
		try {
			let manifest: Record<string, unknown> = {};
			for (const source of ['.claude-plugin/plugin.json', '.plugin/plugin.json', 'plugin.json']) {
				try { manifest = JSON.parse((await read(source)).toString('utf8')) as Record<string, unknown>; break; } catch (error) { if (!(error instanceof RpcError)) { throw error; } }
			}
			for (const [root, type] of Object.entries(roots)) { await walk(root, 0, type); }
			await fs.mkdir(path.join(temp, '.claude-plugin'), { recursive: true });
			check();
			await fs.writeFile(path.join(temp, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: kebab(typeof manifest.name === 'string' ? manifest.name : plugin.name), ...(typeof manifest.description === 'string' ? { description: manifest.description } : {}), ...(typeof manifest.version === 'string' ? { version: manifest.version } : {}) }));
			await fs.writeFile(path.join(temp, '.ahp-cache.json'), JSON.stringify(cached));
			for (let attempt = 0; ; attempt++) {
				check();
				// A rename already submitted to the OS cannot be cancelled; the copy is complete at this point.
				try { await this.rename(temp, folder); break; } catch (error) {
					check();
					try { return JSON.parse(await fs.readFile(path.join(folder, '.ahp-cache.json'), 'utf8')) as Cached; } catch { /* No completed copy yet. */ }
					if (attempt >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; }
					check();
					await new Promise<void>((resolve, reject) => {
						const abort = (): void => { clearTimeout(timer); reject(new Error('Plugin load deadline exceeded.')); };
						const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, Math.min(50 * (attempt + 1), 300));
						signal.addEventListener('abort', abort, { once: true });
					});
				}
			}
			return cached;
		} finally { await fs.rm(temp, { recursive: true, force: true }); }
	}
}
