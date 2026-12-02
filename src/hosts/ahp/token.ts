/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { timingSafeEqual } from 'node:crypto';
import type * as http from 'node:http';

// A copy of the token checks in the HTTP server, kept here so the AHP path never imports from it.
const SESSION_COOKIE = 'acp_hub_token';

function headerOf(request: http.IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	const text = (Array.isArray(value) ? value[0] : value)?.trim();
	return text ? text : undefined;
}

/** A request is let in by the bearer header, or by the cookie a browser got from `/?token=...`. */
export function carriesToken(request: http.IncomingMessage, token: string): boolean {
	return carriesBearer(request, token) || (fromOwnPage(request) && sameToken(cookieToken(request), token));
}

/** Whether the request names no other origin, so the cookie speaks for the user. */
function fromOwnPage(request: http.IncomingMessage): boolean {
	const origin = headerOf(request, 'origin');
	return origin === undefined || origin === `http://${headerOf(request, 'host')}`;
}

function cookieToken(request: http.IncomingMessage): string | undefined {
	for (const pair of headerOf(request, 'cookie')?.split(';') ?? []) {
		const at = pair.indexOf('=');
		if (at > 0 && pair.slice(0, at).trim() === SESSION_COOKIE) {
			try {
				return decodeURIComponent(pair.slice(at + 1).trim());
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

export function sameToken(offered: string | undefined, token: string): boolean {
	if (offered === undefined) {
		return false;
	}
	const actual = Buffer.from(offered);
	const expected = Buffer.from(token);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function carriesBearer(request: http.IncomingMessage, token: string): boolean {
	const header = headerOf(request, 'authorization');
	if (!header) {
		return false;
	}
	const expected = Buffer.from(`Bearer ${token}`);
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}
