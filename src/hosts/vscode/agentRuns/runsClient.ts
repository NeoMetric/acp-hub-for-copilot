/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RUN_CLOSED_CODE, RUNS_ROUTE, RUN_OPTIONS_ROUTE, type RunCreatedWire, type RunCreateWire, type RunEventWire, type RunLogWire, type RunOptionsWire, type RunPromptWire, type RunReplyWire } from '../../http/wire';
import { sendToServer, ServerChatError } from '../serverClient';
import type { ServerEndpoint } from '../serverLink';

/** The run was closed or lost its agent; the caller continues in a new run. */
export class RunClosedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RunClosedError';
	}
}

export interface RunsClient {
	options(): Promise<RunOptionsWire>;
	create(input: RunCreateWire): Promise<RunCreatedWire>;
	/** Resolves after `end`/`error`/abort; throws RunClosedError on 409 run_closed, ServerChatError on other refusals. */
	prompt(runId: string, input: RunPromptWire, onEvent: (event: RunEventWire) => void, signal: AbortSignal): Promise<void>;
	/** A 404 is swallowed: the request was already settled. */
	reply(runId: string, reply: RunReplyWire): Promise<void>;
	cancel(runId: string): Promise<void>;
	/** A 404 is swallowed. */
	close(runId: string): Promise<void>;
	/** A 404 gives undefined. */
	log(runId: string): Promise<RunLogWire | undefined>;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

/** The window's HTTP client for the Agent Runs routes. */
export function runsClient(endpoint: () => Promise<ServerEndpoint>): RunsClient {
	const call = async (route: string, init: RequestInit, what: string): Promise<Response> => sendToServer(await endpoint(), route, init, what);
	const json = (value: unknown): RequestInit => ({ method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(value) });
	/** Runs a request whose 404 means there is nothing left to do. */
	const unlessGone = async (request: Promise<Response>): Promise<Response | undefined> => {
		try {
			return await request;
		} catch (error) {
			if (error instanceof ServerChatError && error.status === 404) {
				return undefined;
			}
			throw error;
		}
	};

	return {
		async options() {
			return await (await call(RUN_OPTIONS_ROUTE, { method: 'GET' }, 'the run options')).json() as RunOptionsWire;
		},
		async create(input) {
			return await (await call(RUNS_ROUTE, json(input), 'opening a run')).json() as RunCreatedWire;
		},
		async prompt(runId, input, onEvent, signal) {
			let response: Response;
			try {
				response = await call(`${RUNS_ROUTE}/${runId}/prompt`, { ...json(input), signal }, 'the run turn');
			} catch (error) {
				if (signal.aborted) {
					return;
				}
				// A server that restarted knows no run, so an old run is as good as closed.
				if (error instanceof ServerChatError && (error.status === 404 || (error.status === 409 && error.code === RUN_CLOSED_CODE))) {
					throw new RunClosedError(error.message);
				}
				throw error;
			}
			const stream = response.body;
			if (!stream) {
				throw new ServerChatError('The server answered the run turn with no stream.');
			}
			const reader = stream.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) {
						return;
					}
					buffer += decoder.decode(value, { stream: true });
					for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
						const line = buffer.slice(0, at).replace(/\r$/, '');
						buffer = buffer.slice(at + 1);
						if (!line.startsWith('data:')) {
							continue;
						}
						const event = parseEvent(line.slice('data:'.length).trim());
						if (!event) {
							continue;
						}
						onEvent(event);
						if (event.type === 'end' || event.type === 'error') {
							return;
						}
					}
				}
			} catch (error) {
				if (signal.aborted) {
					return;
				}
				throw new ServerChatError(`The run stream was cut: ${error instanceof Error ? error.message : String(error)}`);
			} finally {
				try {
					await reader.cancel();
				} catch {
					// The stream is already gone.
				}
			}
		},
		async reply(runId, reply) {
			await unlessGone(call(`${RUNS_ROUTE}/${runId}/replies`, json(reply), 'the run reply'));
		},
		async cancel(runId) {
			await unlessGone(call(`${RUNS_ROUTE}/${runId}/cancel`, { method: 'POST' }, 'the run cancel'));
		},
		async close(runId) {
			await unlessGone(call(`${RUNS_ROUTE}/${runId}`, { method: 'DELETE' }, 'closing the run'));
		},
		async log(runId) {
			const response = await unlessGone(call(`${RUNS_ROUTE}/${runId}`, { method: 'GET' }, 'the run log'));
			return response ? await response.json() as RunLogWire : undefined;
		},
	};
}

function parseEvent(payload: string): RunEventWire | undefined {
	try {
		const value = JSON.parse(payload) as unknown;
		return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string' ? value as RunEventWire : undefined;
	} catch {
		return undefined;
	}
}
