/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { AhpConnection } from './connection';
import { INVALID_PARAMS, NOT_FOUND, RpcError } from './connection';
import { CONTENT_SCHEME } from './edits';

export const PERMISSION_DENIED = -32009;
export const ALREADY_EXISTS = -32010;
export const CONFLICT = -32011;

/** The most a resource read or write moves. */
export const MAX_RESOURCE_BYTES = 16 * 1024 * 1024;

const realpath = promisify(fs.realpath.native);

type Handler = (connection: AhpConnection, params: Record<string, unknown>) => Promise<unknown>;

/** What the resource methods need of the sessions. */
export interface ResourceSessions {
	/** The text stored under a content URI. */
	contentOf(uri: string): string | undefined;
	/** The working folders of every session, as paths. */
	folders(): string[];
}

/** Where a resolved path lies. */
interface Located {
	/** The path with every link followed; the one that is read or written. */
	real: string;
	/** The path as asked for, with `.` and `..` resolved. */
	lexical: string;
	/** Whether it lies in a session's folder; otherwise it is only under the home folder. */
	inSession: boolean;
}

const caseKey = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;

/** Whether `target` is `root` or lies under it; the match is on whole path segments. */
function within(root: string, target: string): boolean {
	const base = caseKey(root);
	const prefix = base.endsWith(path.sep) ? base : base + path.sep;
	const candidate = caseKey(target);
	return candidate === base || candidate.startsWith(prefix);
}

const isUnc = (target: string): boolean => process.platform === 'win32' && /^[\\/]{2}/.test(target);

const denied = (uri: string): RpcError => new RpcError(PERMISSION_DENIED, `The resource ${uri} is outside the folders of the sessions.`);

/**
 * The path with every link followed. A path that does not exist yet is the nearest parent that does,
 * followed, with the rest put back. A link whose target is missing is refused, because a write
 * through it would create the target wherever it points.
 */
async function realpathOf(target: string): Promise<string> {
	let current = path.resolve(target);
	const rest: string[] = [];
	for (; ;) {
		try {
			return path.join(await realpath(current), ...rest);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'ENOENT' && code !== 'ENOTDIR') {
				throw error;
			}
		}
		try {
			await fs.promises.lstat(current);
			throw new RpcError(PERMISSION_DENIED, 'A link whose target is missing cannot be followed.');
		} catch (error) {
			if (error instanceof RpcError) {
				throw error;
			}
		}
		const parent = path.dirname(current);
		if (parent === current) {
			throw new RpcError(NOT_FOUND, 'The resource does not exist.');
		}
		rest.unshift(path.basename(current));
		current = parent;
	}
}

function fsError(error: unknown, uri: string): Error {
	if (error instanceof RpcError) {
		return error;
	}
	switch ((error as NodeJS.ErrnoException).code) {
		case 'ENOENT':
		case 'ENOTDIR':
			return new RpcError(NOT_FOUND, `The resource ${uri} does not exist.`);
		case 'EACCES':
		case 'EPERM':
			return new RpcError(PERMISSION_DENIED, `The resource ${uri} cannot be accessed.`);
		case 'EEXIST':
			return new RpcError(ALREADY_EXISTS, `The resource ${uri} already exists.`);
		case 'EISDIR':
			return new RpcError(INVALID_PARAMS, `The resource ${uri} is a directory.`);
		default:
			return error instanceof Error ? error : new Error(String(error));
	}
}

const etagOf = (stat: fs.Stats): string => `${stat.mtimeMs}-${stat.size}`;

function uriOf(params: Record<string, unknown>, field = 'uri'): string {
	const uri = params[field];
	if (typeof uri !== 'string' || uri === '') {
		throw new RpcError(INVALID_PARAMS, `The request needs a ${field}.`);
	}
	return uri;
}

function bytesOf(params: Record<string, unknown>): Buffer {
	const { data, encoding } = params;
	if (typeof data !== 'string' || (encoding !== 'utf-8' && encoding !== 'base64')) {
		throw new RpcError(INVALID_PARAMS, 'resourceWrite needs data and an encoding of utf-8 or base64.');
	}
	const bytes = Buffer.from(data, encoding === 'base64' ? 'base64' : 'utf8');
	if (bytes.length > MAX_RESOURCE_BYTES) {
		throw new RpcError(INVALID_PARAMS, 'The data is too large.');
	}
	return bytes;
}

/** Where `bytes` go in a file that holds `old`, by the write mode and position. */
function placed(old: Buffer, bytes: Buffer, mode: unknown, position: unknown): Buffer {
	const offset = typeof position === 'number' && position > 0 ? Math.floor(position) : 0;
	if (mode === 'append') {
		const at = Math.max(0, old.length - offset);
		return Buffer.concat([old.subarray(0, at), bytes, old.subarray(at)]);
	}
	if (mode === 'insert') {
		const at = Math.min(old.length, offset);
		return Buffer.concat([old.subarray(0, at), bytes, old.subarray(at)]);
	}
	return Buffer.concat([old.subarray(0, Math.min(old.length, offset)), bytes]);
}

/**
 * The resource methods. A `file:` resource is served only under a session's working folder; the
 * home folder may also be listed and resolved as a directory, so a client can browse for a folder.
 * Every path is checked after its links are followed.
 */
export class Resources {
	constructor(private readonly sessions: ResourceSessions) { }

	register(handlers: Map<string, Handler>): void {
		handlers.set('resourceRead', (_connection, params) => this.read(params));
		handlers.set('resourceWrite', (_connection, params) => this.write(params));
		handlers.set('resourceList', (_connection, params) => this.list(params));
		handlers.set('resourceResolve', (_connection, params) => this.resolve(params));
	}

	/** Finds the file a `file:` URI names and whether it may be used; `browse` also admits what is under the home folder. */
	private async locate(uri: string, browse: boolean): Promise<Located> {
		if (!uri.startsWith('file:')) {
			throw new RpcError(INVALID_PARAMS, `The resource ${uri} is not a file URI.`);
		}
		let lexical: string;
		try {
			lexical = path.resolve(fileURLToPath(uri));
		} catch {
			throw new RpcError(INVALID_PARAMS, `The resource ${uri} is not a valid file URI.`);
		}
		const folders = this.sessions.folders();
		if (isUnc(lexical) && !folders.some(isUnc)) {
			// Resolving a network path would open a connection to its host.
			throw denied(uri);
		}
		let real: string;
		try {
			real = await realpathOf(lexical);
		} catch (error) {
			if (error instanceof RpcError && error.code === NOT_FOUND) {
				// Nothing of the path exists, so there is nothing to say about it either.
				throw denied(uri);
			}
			throw fsError(error, uri);
		}
		for (const folder of folders) {
			const root = await realpathOf(folder).catch(() => undefined);
			if (root !== undefined && within(root, real)) {
				return { real, lexical, inSession: true };
			}
		}
		if (browse) {
			const home = await realpathOf(os.homedir()).catch(() => undefined);
			if (home !== undefined && within(home, real)) {
				return { real, lexical, inSession: false };
			}
		}
		throw denied(uri);
	}

	private async read(params: Record<string, unknown>): Promise<unknown> {
		const uri = uriOf(params);
		if (uri.startsWith(CONTENT_SCHEME)) {
			const text = this.sessions.contentOf(uri);
			if (text === undefined) {
				throw new RpcError(NOT_FOUND, `The resource ${uri} does not exist.`);
			}
			return params.encoding === 'base64'
				? { data: Buffer.from(text, 'utf8').toString('base64'), encoding: 'base64', contentType: 'text/plain' }
				: { data: text, encoding: 'utf-8', contentType: 'text/plain' };
		}
		const { real } = await this.locate(uri, false);
		try {
			const stat = await fs.promises.stat(real);
			if (stat.isDirectory()) {
				throw new RpcError(INVALID_PARAMS, `The resource ${uri} is a directory.`);
			}
			if (stat.size > MAX_RESOURCE_BYTES) {
				throw new RpcError(INVALID_PARAMS, `The resource ${uri} is too large.`);
			}
			const bytes = await fs.promises.readFile(real);
			if (params.encoding !== 'base64') {
				try {
					return { data: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encoding: 'utf-8', contentType: 'text/plain' };
				} catch {
					// Not text; it goes as bytes.
				}
			}
			return { data: bytes.toString('base64'), encoding: 'base64' };
		} catch (error) {
			throw fsError(error, uri);
		}
	}

	private async write(params: Record<string, unknown>): Promise<unknown> {
		const uri = uriOf(params);
		if (uri.startsWith(CONTENT_SCHEME)) {
			throw new RpcError(PERMISSION_DENIED, `The resource ${uri} cannot be written.`);
		}
		const bytes = bytesOf(params);
		const { real } = await this.locate(uri, false);
		try {
			const existing = await fs.promises.stat(real).catch((error: NodeJS.ErrnoException) => {
				if (error.code === 'ENOENT') {
					return undefined;
				}
				throw error;
			});
			if (existing?.isDirectory()) {
				throw new RpcError(INVALID_PARAMS, `The resource ${uri} is a directory.`);
			}
			if (params.createOnly === true && existing) {
				throw new RpcError(ALREADY_EXISTS, `The resource ${uri} already exists.`);
			}
			if (typeof params.ifMatch === 'string' && (!existing || etagOf(existing) !== params.ifMatch)) {
				throw new RpcError(CONFLICT, `The resource ${uri} has changed.`);
			}
			const atEnd = params.mode === 'append' && !(typeof params.position === 'number' && params.position > 0);
			if (atEnd) {
				// The file system appends atomically, so concurrent appenders do not lose each other's data.
				await fs.promises.writeFile(real, bytes, { flag: params.createOnly === true ? 'ax' : 'a' });
				return {};
			}
			const partial = params.mode === 'append' || params.mode === 'insert' || (typeof params.position === 'number' && params.position > 0);
			const old = existing && partial ? await fs.promises.readFile(real) : Buffer.alloc(0);
			await fs.promises.writeFile(real, partial ? placed(old, bytes, params.mode, params.position) : bytes, params.createOnly === true ? { flag: 'wx' } : undefined);
			return {};
		} catch (error) {
			throw fsError(error, uri);
		}
	}

	private async list(params: Record<string, unknown>): Promise<unknown> {
		const uri = uriOf(params);
		const { real } = await this.locate(uri, true);
		try {
			if (!(await fs.promises.stat(real)).isDirectory()) {
				throw new RpcError(INVALID_PARAMS, `The resource ${uri} is not a directory.`);
			}
			const entries = await Promise.all((await fs.promises.readdir(real, { withFileTypes: true })).map(async entry => {
				const directory = entry.isSymbolicLink()
					? await fs.promises.stat(path.join(real, entry.name)).then(stat => stat.isDirectory(), () => false)
					: entry.isDirectory();
				return { name: entry.name, type: directory ? 'directory' as const : 'file' as const };
			}));
			return { entries };
		} catch (error) {
			throw fsError(error, uri);
		}
	}

	private async resolve(params: Record<string, unknown>): Promise<unknown> {
		const uri = uriOf(params);
		const located = await this.locate(uri, true);
		const follow = params.followSymlinks !== false;
		try {
			const stat = await fs.promises.stat(located.real);
			if (!located.inSession && !stat.isDirectory()) {
				throw denied(uri);
			}
			const own = follow ? stat : await fs.promises.lstat(located.lexical);
			return {
				uri: follow ? pathToFileURL(located.real).href : uri,
				type: own.isSymbolicLink() ? 'symlink' : own.isDirectory() ? 'directory' : 'file',
				...(own.isDirectory() ? {} : { size: own.size }),
				mtime: own.mtime.toISOString(),
				ctime: own.birthtime.toISOString(),
				// A write compares against the target, which is what it changes, so the etag is the target's.
				etag: etagOf(stat),
			};
		} catch (error) {
			throw fsError(error, uri);
		}
	}
}
