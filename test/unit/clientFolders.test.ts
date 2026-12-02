/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest';
import { ClientFolders, pickerNamesOf } from '../../src/core/clientFolders';
import { closeServers, start } from './engine/serverHarness';

afterEach(closeServers);

describe('ClientFolders', () => {
	it('lists the most recent report first without duplicates', () => {
		const folders = new ClientFolders();
		folders.report('a', ['/one', '/two'], 100);
		folders.report('b', ['/two', '/three'], 200);
		expect(folders.recent()).toEqual(['/two', '/three', '/one']);
	});

	it('forgets a client that reports no folders', () => {
		const folders = new ClientFolders();
		folders.report('a', ['/one'], 100);
		folders.report('b', ['/two'], 200);
		folders.report('b', [], 300);
		expect(folders.recent()).toEqual(['/one']);
	});
});

const names = {
	approval: { key: 'a', manual: 'm', allowAll: 'all' },
	mode: { key: 'b', interactive: 'i', autopilot: 'p' },
};

describe('pickerNamesOf', () => {
	it('accepts complete names', () => {
		expect(pickerNamesOf(names)).toEqual(names);
	});

	it('refuses a missing value, equal keys, the key folder and equal values', () => {
		expect(pickerNamesOf({ ...names, mode: { ...names.mode, autopilot: '' } })).toBeUndefined();
		expect(pickerNamesOf({ approval: names.approval })).toBeUndefined();
		expect(pickerNamesOf({ ...names, mode: { ...names.mode, key: 'a' } })).toBeUndefined();
		expect(pickerNamesOf({ ...names, approval: { ...names.approval, key: 'folder' } })).toBeUndefined();
		expect(pickerNamesOf({ ...names, approval: { ...names.approval, allowAll: 'm' } })).toBeUndefined();
	});
});

describe('ClientFolders pickers', () => {
	it('gives the latest report\'s names and forgets them with the client', () => {
		const folders = new ClientFolders();
		const other = { ...names, mode: { ...names.mode, key: 'c' } };
		folders.report('a', ['/one'], 100);
		folders.setPickers('a', names);
		folders.report('b', ['/two'], 200);
		folders.setPickers('b', other);
		expect(folders.latestPickers()).toEqual(other);
		folders.report('b', []);
		expect(folders.latestPickers()).toEqual(names);
	});
});

describe('PUT /v1/client/folders', () => {
	it('keeps valid pickers and answers 400 to invalid ones', async () => {
		const server = await start();
		const put = (body: unknown) => fetch(`${server.url}/v1/client/folders`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
		expect((await put({ clientId: 'c', folders: ['/a'], pickers: names })).status).toBe(204);
		expect(server.clientFolders.latestPickers()).toEqual(names);
		const refused = await put({ clientId: 'c', folders: ['/a'], pickers: { ...names, mode: { ...names.mode, key: 'folder' } } });
		expect(refused.status).toBe(400);
		expect((await refused.json()).error.message).toBe('The pickers field is not valid.');
	});

	it('does not keep pickers for a client that reports no folders', async () => {
		const server = await start();
		expect((await put(server.url, { clientId: 'c', folders: [], pickers: names })).status).toBe(204);
		expect(server.clientFolders.latestPickers()).toBeUndefined();
	});

	async function put(url: string, body: unknown): Promise<Response> {
		return fetch(`${url}/v1/client/folders`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	}

	it('answers 204 and updates the registry', async () => {
		const server = await start();
		const response = await put(server.url, { clientId: 'c1', folders: ['/work/a'] });
		expect(response.status).toBe(204);
		expect(server.clientFolders.recent()).toEqual(['/work/a']);
		expect((await put(server.url, { clientId: 'c1', folders: [] })).status).toBe(204);
		expect(server.clientFolders.recent()).toEqual([]);
	});

	it('answers 400 to a body of the wrong shape', async () => {
		const server = await start();
		expect((await put(server.url, { clientId: 1, folders: [] })).status).toBe(400);
		expect((await put(server.url, { clientId: 'c', folders: 'x' })).status).toBe(400);
		expect((await put(server.url, { clientId: 'c', folders: [1] })).status).toBe(400);
	});
});
