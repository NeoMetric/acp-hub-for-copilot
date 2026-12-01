/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import WebSocket from 'ws';
import type { ActionEnvelope, StateAction } from '../../../src/hosts/ahp/protocol';

export class RpcError extends Error {
	constructor(readonly code: number, message: string, readonly data?: unknown) {
		super(message);
	}
}

export interface AhpClient {
	call<T = unknown>(method: string, params: object): Promise<T>;
	dispatch(channel: string, action: StateAction, clientSeq?: number): void;
	/** Every action envelope the server has sent so far. */
	actions(): ActionEnvelope[];
	/** Resolves when `predicate` holds over the received actions; rejects after `ms`. */
	waitFor(predicate: (actions: ActionEnvelope[]) => boolean, ms?: number): Promise<void>;
	/** Answers server-to-client requests of this method with the handler's result. */
	onRequest(method: string, handler: (params: unknown) => unknown): void;
	/** Every notification (other than `action`) the server has sent. */
	notifications(): Array<{ method: string; params: unknown }>;
	close(): Promise<void>;
}

/** Opens a connection to the endpoint and speaks raw JSON-RPC over it. */
export async function connect(url: string, token?: string): Promise<AhpClient> {
	const target = token === undefined ? url : `${url}?tkn=${encodeURIComponent(token)}`;
	const socket = new WebSocket(target);
	await new Promise<void>((resolve, reject) => {
		socket.once('open', () => resolve());
		socket.once('error', reject);
		socket.once('unexpected-response', (_request, response) => {
			socket.terminate();
			reject(new Error(`HTTP ${response.statusCode}`));
		});
	});
	let nextId = 1;
	const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	const received: ActionEnvelope[] = [];
	const notices: Array<{ method: string; params: unknown }> = [];
	const handlers = new Map<string, (params: unknown) => unknown>();
	const watchers = new Set<() => void>();

	socket.on('message', data => {
		const message = JSON.parse(data.toString()) as { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
		if (message.method !== undefined && message.id !== undefined) {
			const handler = handlers.get(message.method);
			const reply = handler
				? { jsonrpc: '2.0', id: message.id, result: handler(message.params) ?? null }
				: { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
			socket.send(JSON.stringify(reply));
		} else if (message.method !== undefined) {
			if (message.method === 'action') {
				received.push(message.params as ActionEnvelope);
			} else {
				notices.push({ method: message.method, params: message.params });
			}
			for (const watcher of [...watchers]) {
				watcher();
			}
		} else if (typeof message.id === 'number') {
			const waiting = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) {
				waiting?.reject(new RpcError(message.error.code, message.error.message, message.error.data));
			} else {
				waiting?.resolve(message.result);
			}
		}
	});

	return {
		call: <T>(method: string, params: object) => new Promise<T>((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve: value => resolve(value as T), reject });
			socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
		}),
		dispatch: (channel, action, clientSeq = nextId++) => {
			socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'dispatchAction', params: { channel, clientSeq, action } }));
		},
		actions: () => received,
		notifications: () => notices,
		waitFor: (predicate, ms = 5000) => new Promise<void>((resolve, reject) => {
			const check = (): void => {
				if (predicate(received)) {
					clearTimeout(timer);
					watchers.delete(check);
					resolve();
				}
			};
			const timer = setTimeout(() => {
				watchers.delete(check);
				reject(new Error('Timed out waiting for actions.'));
			}, ms);
			watchers.add(check);
			check();
		}),
		onRequest: (method, handler) => { handlers.set(method, handler); },
		close: () => new Promise<void>(resolve => {
			if (socket.readyState === WebSocket.CLOSED) {
				resolve();
				return;
			}
			socket.once('close', () => resolve());
			socket.close();
		}),
	};
}
