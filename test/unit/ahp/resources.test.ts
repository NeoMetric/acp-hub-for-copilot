/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ROOT } from '../../../src/hosts/ahp/protocol';
import { closeServers, mockAdapter, start, type RunningServer } from '../engine/serverHarness';
import { connect, RpcError, type AhpClient } from './ahpClient';

const clients: AhpClient[] = [];
const outside: string[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.close()));
	await closeServers();
	for (const folder of outside.splice(0)) {
		fs.rmSync(folder, { recursive: true, force: true });
	}
});

const SESSION = 'ahp-session:/s1';

async function opened(): Promise<{ server: RunningServer; client: AhpClient; folder: string }> {
	const server = await start([{ adapter: mockAdapter() }], { token: 't' });
	const client = await connect(server.ahpUrl, 't');
	clients.push(client);
	await client.call('initialize', { channel: ROOT, protocolVersions: ['1.1.0'], clientId: 'c1', initialSubscriptions: [] });
	await client.call('createSession', { channel: SESSION, provider: 'mock', workingDirectories: [pathToFileURL(server.root).href] });
	return { server, client, folder: server.root };
}

const read = (client: AhpClient, uri: string): Promise<{ data: string; encoding: string }> => client.call('resourceRead', { channel: ROOT, uri });
const write = (client: AhpClient, uri: string, data: string, extra: object = {}): Promise<unknown> =>
	client.call('resourceWrite', { channel: ROOT, uri, data, encoding: 'utf-8', ...extra });
const urlOf = (file: string): string => pathToFileURL(file).href;

async function codeOf(call: Promise<unknown>): Promise<number | undefined> {
	try {
		await call;
		return undefined;
	} catch (error) {
		return error instanceof RpcError ? error.code : -1;
	}
}

describe('AHP resources', () => {
	it('reads stored edit content', async () => {
		const { server, client } = await opened();
		const contents = server.ahp.sessions.contentsOf(SESSION) as Record<string, string>;
		contents['ahp-hub-content:/s1/0'] = 'before\n';

		expect(await read(client, 'ahp-hub-content:/s1/0')).toMatchObject({ data: 'before\n', encoding: 'utf-8' });
		expect(await codeOf(read(client, 'ahp-hub-content:/s1/9'))).toBe(-32008);
		expect(await codeOf(write(client, 'ahp-hub-content:/s1/0', 'x'))).toBe(-32009);
	});

	it('reads and writes files in the session folder', async () => {
		const { client, folder } = await opened();
		const file = path.join(folder, 'a.txt');
		await write(client, urlOf(file), 'héllo\n');
		expect(fs.readFileSync(file, 'utf8')).toBe('héllo\n');
		expect(await read(client, urlOf(file))).toMatchObject({ data: 'héllo\n', encoding: 'utf-8' });

		await write(client, urlOf(file), Buffer.from('xy').toString('base64'), { encoding: 'base64', mode: 'append' });
		expect(fs.readFileSync(file, 'utf8')).toBe('héllo\nxy');
		expect(await codeOf(write(client, urlOf(file), 'again', { createOnly: true }))).toBe(-32010);

		const binary = path.join(folder, 'b.bin');
		fs.writeFileSync(binary, Buffer.from([0xff, 0xfe, 0x00]));
		expect(await read(client, urlOf(binary))).toEqual(expect.objectContaining({ data: Buffer.from([0xff, 0xfe, 0x00]).toString('base64'), encoding: 'base64' }));

		fs.mkdirSync(path.join(folder, 'sub'));
		const listing = await client.call<{ entries: Array<{ name: string; type: string }> }>('resourceList', { channel: ROOT, uri: urlOf(folder) });
		expect(listing.entries).toEqual(expect.arrayContaining([{ name: 'a.txt', type: 'file' }, { name: 'sub', type: 'directory' }]));
		const resolved = await client.call<{ type: string; size: number }>('resourceResolve', { channel: ROOT, uri: urlOf(file) });
		expect(resolved).toMatchObject({ type: 'file', size: 9 });
	});

	it('refuses resources outside the session folders', async () => {
		const { client, folder } = await opened();
		const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ahp-outside-'));
		outside.push(other);
		fs.writeFileSync(path.join(other, 'secret.txt'), 'secret');
		// A sibling whose name starts with the folder's name is not inside it.
		const sibling = `${folder}-sibling`;
		fs.mkdirSync(sibling);
		outside.push(sibling);
		fs.writeFileSync(path.join(sibling, 'x.txt'), 'x');

		expect(await codeOf(read(client, urlOf(path.join(other, 'secret.txt'))))).toBe(-32009);
		expect(await codeOf(read(client, urlOf(path.join(sibling, 'x.txt'))))).toBe(-32009);
		expect(await codeOf(read(client, urlOf(path.join(folder, '..', path.basename(other), 'secret.txt'))))).toBe(-32009);
		expect(await codeOf(read(client, `${urlOf(folder)}/%2e%2e/${path.basename(other)}/secret.txt`))).toBe(-32009);
		expect(await codeOf(write(client, urlOf(path.join(other, 'new.txt')), 'x'))).toBe(-32009);
		expect(fs.existsSync(path.join(other, 'new.txt'))).toBe(false);
		expect(await codeOf(read(client, 'file:///' + (process.platform === 'win32' ? 'C:/Windows/win.ini' : 'etc/passwd')))).toBe(-32009);

		let linked = true;
		try {
			fs.symlinkSync(other, path.join(folder, 'link'), 'junction');
			fs.symlinkSync(path.join(other, 'missing'), path.join(folder, 'dangling'), 'junction');
		} catch {
			linked = false;
		}
		if (linked) {
			expect(await codeOf(read(client, urlOf(path.join(folder, 'link', 'secret.txt'))))).toBe(-32009);
			expect(await codeOf(write(client, urlOf(path.join(folder, 'link', 'new.txt')), 'x'))).toBe(-32009);
			expect(await codeOf(write(client, urlOf(path.join(folder, 'dangling')), 'x'))).toBe(-32009);
			expect(fs.existsSync(path.join(other, 'new.txt'))).toBe(false);
			expect(fs.existsSync(path.join(other, 'missing'))).toBe(false);
		}
	});

	it('lists a home directory for folder browsing', async () => {
		const { client } = await opened();
		const home = urlOf(os.homedir());
		const listing = await client.call<{ entries: unknown[] }>('resourceList', { channel: ROOT, uri: home });
		expect(Array.isArray(listing.entries)).toBe(true);
		expect(await client.call('resourceResolve', { channel: ROOT, uri: home })).toMatchObject({ type: 'directory' });
		// Browsing does not open files.
		const file = fs.readdirSync(os.homedir(), { withFileTypes: true }).find(entry => entry.isFile());
		if (file) {
			expect(await codeOf(read(client, urlOf(path.join(os.homedir(), file.name))))).toBe(-32009);
			expect(await codeOf(client.call('resourceResolve', { channel: ROOT, uri: urlOf(path.join(os.homedir(), file.name)) }))).toBe(-32009);
		}
	});

	it('keeps every concurrent append', async () => {
		const { client, folder } = await opened();
		const file = path.join(folder, 'log.txt');
		fs.writeFileSync(file, 'start\n');
		const lines = Array.from({ length: 20 }, (_, index) => `line${index}\n`);
		await Promise.all(lines.map(line => write(client, urlOf(file), line, { mode: 'append' })));

		const written = fs.readFileSync(file, 'utf8');
		expect(written.startsWith('start\n')).toBe(true);
		expect(written.split('\n').slice(1, -1).sort()).toEqual(lines.map(line => line.trim()).sort());
	});

	it('keeps a byte order mark through a read and write', async () => {
		const { client, folder } = await opened();
		const file = path.join(folder, 'bom.txt');
		fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi')]));
		const { data } = await read(client, urlOf(file));
		expect(data).toBe('﻿hi');

		await write(client, urlOf(file), data);
		expect([...fs.readFileSync(file)]).toEqual([0xef, 0xbb, 0xbf, 0x68, 0x69]);
	});

	it('matches the etag of a symlink to its target', async () => {
		const { client, folder } = await opened();
		const target = path.join(folder, 'target.txt');
		fs.writeFileSync(target, 'one');
		try {
			fs.symlinkSync(target, path.join(folder, 'alias.txt'), 'file');
		} catch {
			return;
		}
		const { etag } = await client.call<{ etag: string }>('resourceResolve', { channel: ROOT, uri: urlOf(path.join(folder, 'alias.txt')), followSymlinks: false });
		await write(client, urlOf(target), 'two', { ifMatch: etag });
		expect(fs.readFileSync(target, 'utf8')).toBe('two');
	});

	it.skipIf(process.platform !== 'win32')('refuses a network path unless a session folder is one', async () => {
		const { client } = await opened();

		expect(await codeOf(read(client, 'file://ahp-unc-test.invalid/share/x.txt'))).toBe(-32009);
		expect(await codeOf(client.call('resourceResolve', { channel: ROOT, uri: 'file://ahp-unc-test.invalid/share' }))).toBe(-32009);
	});

	it('answers -32008 for a missing file', async () => {
		const { client, folder } = await opened();

		expect(await codeOf(read(client, urlOf(path.join(folder, 'nope.txt'))))).toBe(-32008);
		expect(await codeOf(client.call('resourceResolve', { channel: ROOT, uri: urlOf(path.join(folder, 'nope.txt')) }))).toBe(-32008);
		expect(await codeOf(client.call('resourceList', { channel: ROOT, uri: urlOf(path.join(folder, 'nope')) }))).toBe(-32008);
	});
});
