/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { Host, type AhpDeps, type AhpHost } from './host';
import { AHP_PATH } from './protocol';
import { carriesToken, sameToken } from './token';

/** Serves the Agent Host Protocol over WebSocket on the server's own port. */
export function attachAhp(server: http.Server, deps: AhpDeps): AhpHost {
	const sockets = new WebSocketServer({ noServer: true });
	const host = new Host(deps);
	const onUpgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1');
		if (url.pathname !== AHP_PATH) {
			socket.destroy();
			return;
		}
		const { token } = deps;
		if (token !== undefined && !carriesToken(request, token) && !sameToken(url.searchParams.get('tkn') ?? undefined, token)) {
			socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
			socket.destroy();
			return;
		}
		sockets.handleUpgrade(request, socket, head, ws => host.accept(ws));
	};
	server.on('upgrade', onUpgrade);
	let disposed: Promise<void> | undefined;
	const dispose = (): Promise<void> => {
		disposed ??= (async () => {
			server.off('upgrade', onUpgrade);
			const hosted = host.dispose();
			// A peer that never answers the close handshake must not keep the server from closing.
			for (const client of sockets.clients) {
				client.terminate();
			}
			await hosted;
			await new Promise<void>(resolve => sockets.close(() => resolve()));
		})();
		return disposed;
	};
	// Node's 'close' waits for upgraded sockets, which it no longer tracks, so closing must release them first.
	const closeServer = server.close.bind(server);
	server.close = ((callback?: (error?: Error) => void) => {
		void dispose();
		return closeServer(callback);
	}) as typeof server.close;
	server.on('close', () => { void dispose(); });
	return {
		channels: host.channels,
		handlers: host.handlers,
		sessions: host.sessions,
		turns: host.turns,
		broadcast: envelope => host.broadcast(envelope),
		connections: () => host.connections(),
		dispose,
	};
}

export type { AhpDeps, AhpHost };
