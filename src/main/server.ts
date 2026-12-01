/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path';
import { createHeadlessComposition, migrateServerFiles } from '../composition/headless';
import type { CancellationToken } from '../engine/acp/emitter';
import type { ToolBridge } from '../engine/chat/types';
import { McpBridge, type McpToolResult } from '../engine/mcp/bridge';
import type { Part } from '../engine/model/chat';
import { storageRoot } from '../engine/store/paths';
import { loadConfig, serverPortOf } from '../hosts/http/config';
import { migrateStore, ownerOfToken, stderrLog } from '../hosts/http/host';
import { createServer } from '../hosts/http/server';
import { idleMsOf, watchIdle } from './idle';
import { exitWithParent } from './parent';
import { createServerSurface } from './serverSurface';
import { serverToken } from './token';

/** How long a closing server waits for requests that never end, such as a stream no client reads. */
const SHUTDOWN_GRACE_MS = 5_000;

/** The flag a window adds when the server must not outlive it. */
const EXIT_WITH_PARENT_FLAG = '--exit-with-parent';

/** The flag a window adds when the server runs on its own, outside the window's process tree. */
const DETACHED_FLAG = '--detached';

/**
 * The loopback bridge as the engine sees it. The tools and the results are
 * already the engine's own neutral ones; only the cancellation is translated,
 * and the parts are handed over in the shape the agent reads.
 */
function toolBridgeOf(bridge: McpBridge): ToolBridge {
	return {
		registerSession: (tools, execute, options) => bridge.registerSession(
			tools,
			async (name, input, token): Promise<McpToolResult | undefined> => {
				const result = await execute(name, input, signalOf(token));
				return result && { content: result.content.map(toBridgePart), isError: result.isError };
			},
			options,
		),
		updateTools: (token, tools) => bridge.updateTools(token, tools),
		unregisterSession: token => bridge.unregisterSession(token),
		drain: () => bridge.drain(),
	};
}

/** A neutral part as the bridge hands it to the agent: its text, or an image's bytes. */
function toBridgePart(part: Part): unknown {
	return part.type === 'text' ? part.text : part.type === 'image' ? { data: part.data, mimeType: part.mimeType } : part;
}

/** A cancellation the engine reports as the plain signal the rest of the engine watches. */
function signalOf(token: CancellationToken): AbortSignal {
	const controller = new AbortController();
	if (token.isCancellationRequested) {
		controller.abort();
	} else {
		token.onCancellationRequested(() => controller.abort());
	}
	return controller.signal;
}

/** The port `ACP_HUB_PORT` names, or else the saved one; a value that is not a port is a start-up mistake. */
function portOf(value: string | undefined, saved: number): number {
	const text = value?.trim();
	if (!text) {
		return saved;
	}
	const port = Number(text);
	if (!Number.isInteger(port) || port < 0 || port > 65_535) {
		throw new Error(`ACP_HUB_PORT must be a port number, not "${text}".`);
	}
	return port;
}

/**
 * Starts the headless gateway: the engine over the store, the HTTP surface, the
 * loopback binding, and the shutdown that stops the agents on the way out.
 */
export async function startServer(env: NodeJS.ProcessEnv = process.env): Promise<ReturnType<typeof createServer>> {
	// The same root the extension uses, so an agent installed in one gateway is installed in both.
	const root = storageRoot(env);
	// The composition reads the accounts when it is built, so the store is brought up to date first.
	const migrated = await migrateStore({ root, log: stderrLog });
	if (migrated.failed) {
		stderrLog(`The store was not fully migrated; starting with what was done. ${migrated.failed.id} failed (${failureMessage(migrated.failed.error)}); it will be retried on the next start.`, 'warn');
	}
	// Server migrations may move files an agent reads, so they run before any agent can start.
	const serverMigrated = await migrateServerFiles({ root, log: stderrLog });
	if (serverMigrated.failed) {
		stderrLog(`The server files were not fully migrated; starting with what was done. ${serverMigrated.failed.id} failed (${failureMessage(serverMigrated.failed.error)}); it will be retried on the next start.`, 'warn');
	}
	const config = loadConfig(root, stderrLog);
	const port = portOf(env.ACP_HUB_PORT, serverPortOf(config));
	// The token both the extension and any other client send: the operator's, or the stored one,
	// or the one this server makes now, so a hand-started server is never open to a tokenless client.
	const token = serverToken(root, env);
	// The client runs the tools a turn asks for, so the loopback bridge only
	// relays the calls; a chat's session keeps the call parked for the re-post.
	const bridge = new McpBridge(stderrLog);
	const composition = createHeadlessComposition({
		root,
		bridge: toolBridgeOf(bridge),
		log: stderrLog,
		owner: ownerOfToken(token),
		// A window names the extension folder it started the server from; a hand-started server reads it from where it runs.
		extensionDir: env.ACP_HUB_EXTENSION_DIR?.trim() || undefined,
	});
	let boundPort = port;
	const surface = createServerSurface({ config, token, env, port: () => boundPort, stop: () => stop('SIGTERM') });
	const server = createServer({ composition, token, page: { control: composition.control, server: surface, providers: composition.providerControl }, onShutdown: () => stop('SIGTERM'), ahpStore: path.join(root, 'ahp') });

	server.listen(port, '127.0.0.1', () => {
		const address = server.address();
		const bound = typeof address === 'object' && address !== null ? address.port : port;
		boundPort = bound;
		stderrLog(`ACP Hub server listening on http://127.0.0.1:${bound} with a bearer token.`);
		// A window that started this server reads its output or its log file; the token stays out of both.
		if (!process.argv.includes(EXIT_WITH_PARENT_FLAG) && !process.argv.includes(DETACHED_FLAG)) {
			stderrLog(`Open the control page in a browser (it keeps you signed in): http://127.0.0.1:${bound}/?token=${encodeURIComponent(token)}`);
		}
	});
	server.on('error', error => {
		stderrLog(`The server stopped: ${error.message}`, 'error');
		void composition.close().finally(() => {
			bridge.drain();
			process.exit(1);
		});
	});

	let stopping = false;
	const stop = (signal: NodeJS.Signals): void => {
		if (stopping) {
			return;
		}
		stopping = true;
		stderrLog(`Received ${signal}; closing the server.`);
		server.close(() => {
			void composition.close()
				.catch(error => stderrLog(`Could not stop every agent: ${error instanceof Error ? error.message : String(error)}`, 'warn'))
				.finally(() => {
					bridge.drain();
					process.exit(0);
				});
		});
		server.closeIdleConnections();
		// A request that never ends, such as a stream no client reads, must not keep the process alive.
		setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref();
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
	const idleMs = idleMsOf(env.ACP_HUB_IDLE_MINUTES);
	if (idleMs > 0) {
		watchIdle(server, {
			idleMs,
			onIdle: () => {
				stderrLog(`No window used the server for ${idleMs / 60_000} minute(s); closing it.`);
				stop('SIGTERM');
			},
		});
	}
	// A window keeps this server's stdin open; when it closes, the window is gone.
	if (process.argv.includes(EXIT_WITH_PARENT_FLAG)) {
		process.stdin.resume();
		exitWithParent(process.stdin, () => stop('SIGTERM'));
	}

	return server;
}

function failureMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

startServer().catch(error => {
	stderrLog(`The server could not start: ${error instanceof Error ? error.message : String(error)}`, 'error');
	process.exit(1);
});
