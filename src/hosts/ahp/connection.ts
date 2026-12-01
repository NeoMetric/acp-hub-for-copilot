/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type WebSocket from 'ws';

/** A JSON-RPC failure: the code and message go to the peer as they are. */
export class RpcError extends Error {
	constructor(readonly code: number, message: string, readonly data?: unknown) {
		super(message);
	}
}

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const NOT_FOUND = -32008;
export const UNSUPPORTED_PROTOCOL_VERSION = -32005;

export interface RpcMessage {
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

const REQUEST_TIMEOUT_MS = 30_000;

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

/** One client's socket: JSON-RPC in both directions, and the channels it follows. */
export class AhpConnection {
	/** The id the client gave on `initialize` or `reconnect`. */
	clientId = '';
	readonly subscriptions = new Set<string>();
	private readonly pending = new Map<string, Pending>();
	private readonly closeListeners = new Set<() => void>();
	private nextId = 1;
	private closed = false;

	constructor(private readonly socket: WebSocket) {
		socket.on('close', () => this.handleClose());
		socket.on('error', () => this.handleClose());
	}

	/** A request to the client; its id is a string `h<n>`, so it never meets one of the client's own ids. */
	request<T>(method: string, params: object, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (this.closed) {
				reject(new Error('The connection is closed.'));
				return;
			}
			const id = `h${this.nextId++}`;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`The client did not answer ${method} in ${timeoutMs} ms.`));
			}, timeoutMs);
			this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
			this.send({ jsonrpc: '2.0', id, method, params });
		});
	}

	notify(method: string, params: object): void {
		this.send({ jsonrpc: '2.0', method, params });
	}

	respond(id: number | string | null, result: unknown): void {
		this.send({ jsonrpc: '2.0', id, result: result ?? null });
	}

	fail(id: number | string | null, error: RpcError): void {
		this.send({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
	}

	onClose(listener: () => void): () => void {
		if (this.closed) {
			listener();
			return () => {};
		}
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	/** Settles a request of ours when the message answers one; returns whether it did. */
	settle(message: RpcMessage): boolean {
		if (typeof message.id !== 'string' || message.method !== undefined) {
			return false;
		}
		const waiting = this.pending.get(message.id);
		if (!waiting) {
			return false;
		}
		this.pending.delete(message.id);
		clearTimeout(waiting.timer);
		if (message.error) {
			waiting.reject(new RpcError(message.error.code, message.error.message, message.error.data));
		} else {
			waiting.resolve(message.result);
		}
		return true;
	}

	close(): void {
		this.socket.terminate();
	}

	send(frame: object): void {
		if (!this.closed && this.socket.readyState === this.socket.OPEN) {
			this.socket.send(JSON.stringify(frame));
		}
	}

	private handleClose(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		for (const waiting of this.pending.values()) {
			clearTimeout(waiting.timer);
			waiting.reject(new Error('The connection closed.'));
		}
		this.pending.clear();
		for (const listener of this.closeListeners) {
			listener();
		}
		this.closeListeners.clear();
	}
}
