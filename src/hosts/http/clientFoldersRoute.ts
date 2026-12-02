/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'node:http';
import { pickerNamesOf, type ClientFolders } from '../../core/clientFolders';
import { readJsonBody } from './server';
import { CLIENT_FOLDERS_ROUTE, type ClientFoldersWire } from './wire';

/** Serves `PUT /v1/client/folders`. Returns false when the route is not this one. */
export async function handleClientFolders(folders: ClientFolders, route: string, method: string, request: http.IncomingMessage, response: http.ServerResponse): Promise<boolean> {
	if (route !== CLIENT_FOLDERS_ROUTE) {
		return false;
	}
	if (method !== 'PUT') {
		sendError(response, 405, `Use PUT for ${CLIENT_FOLDERS_ROUTE}.`, { Allow: 'PUT' });
		return true;
	}
	let body: Record<string, unknown>;
	try {
		body = (await readJsonBody(request)).body;
	} catch (error) {
		sendError(response, 400, error instanceof Error ? error.message : String(error));
		return true;
	}
	if (typeof body.clientId !== 'string' || !Array.isArray(body.folders) || !body.folders.every(folder => typeof folder === 'string')) {
		sendError(response, 400, 'The body must be { clientId: string, folders: string[] }.');
		return true;
	}
	const pickers = body.pickers === undefined ? undefined : pickerNamesOf(body.pickers);
	if (body.pickers !== undefined && !pickers) {
		sendError(response, 400, 'The pickers field is not valid.');
		return true;
	}
	const wire = body as unknown as ClientFoldersWire;
	folders.report(wire.clientId, wire.folders);
	if (wire.folders.length > 0) {
		folders.setPickers(wire.clientId, pickers);
	}
	response.writeHead(204);
	response.end();
	return true;
}

function sendError(response: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
	const body = JSON.stringify({ error: { message, type: 'invalid_request_error', code: null, param: null } });
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...headers });
	response.end(body);
}
