/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest';
import { ClientFolders } from '../../src/core/clientFolders';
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

describe('PUT /v1/client/folders', () => {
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
