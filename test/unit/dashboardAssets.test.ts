/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HeadlessComposition } from '../../src/composition/headless';
import type { ControlSurface } from '../../src/engine/control/ControlService';
import type { HostPort } from '../../src/engine/ports/host';
import { createServer } from '../../src/hosts/http/server';

const MEDIA = path.resolve(__dirname, '..', '..', 'media');
const BUNDLE = path.resolve(__dirname, '..', 'fixtures', 'page-bundle.js');
const STYLE = path.join(MEDIA, 'sidebar.css');

/** These routes never read the control service; the page only subscribes to it when it opens. */
const CONTROL = { agents: () => [], onUsageChange: () => ({ dispose() { } }) } as unknown as ControlSurface;

const cleanups: Array<() => Promise<void>> = [];

/** The real server with a page; these routes never reach the control service. */
async function start(withPage = true): Promise<string> {
	const composition = {
		host: { log: () => undefined } as unknown as HostPort,
		adapters: [],
		serviceOf: () => undefined,
		prefixOwners: () => [],
		prefixOf: key => key,
		reservedBases: () => new Set<string>(),
		close: async () => { },
	} as HeadlessComposition;
	const server = createServer({
		composition,
		page: withPage ? { control: CONTROL, bundle: BUNDLE, style: STYLE } : undefined,
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
	const address = server.address() as AddressInfo;
	cleanups.push(async () => {
		const closed = new Promise<void>(resolve => server.close(() => resolve()));
		server.closeAllConnections();
		await closed;
	});
	return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

describe('the dashboard assets', () => {
	it('serves a self-hosted font as woff2', async () => {
		const url = await start();
		for (const name of ['Geist-Variable.woff2', 'GeistMono-Variable.woff2']) {
			const response = await fetch(`${url}/fonts/${name}`);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toBe('font/woff2');
			const body = Buffer.from(await response.arrayBuffer());
			expect(body.length).toBe(fs.statSync(path.join(MEDIA, 'fonts', name)).size);
		}
	});

	it('answers 404 for anything under /fonts/ that is not a font file', async () => {
		const url = await start();
		for (const request of ['/fonts/..%2Fsidebar.css', '/fonts/x.txt', '/fonts/', '/fonts/%E0%A4%A.woff2', '/fonts/Missing.woff2']) {
			expect((await fetch(`${url}${request}`)).status, request).toBe(404);
		}
	});

	it('does not serve fonts when the server has no page', async () => {
		const url = await start(false);
		expect((await fetch(`${url}/fonts/Geist-Variable.woff2`)).status).toBe(404);
	});

	it('answers a POST to a font with 405 that names GET', async () => {
		const url = await start();
		const response = await fetch(`${url}/fonts/Geist-Variable.woff2`, { method: 'POST' });
		expect(response.status).toBe(405);
		expect(response.headers.get('allow')).toBe('GET');
	});

	it('serves a page shell with no theme variables and no inline style', async () => {
		const url = await start();
		const html = await (await fetch(`${url}/`)).text();
		expect(html).not.toContain('--vscode-');
		expect(html).not.toContain('<style');
	});
});
