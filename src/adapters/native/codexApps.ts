import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

export interface ScannedApp {
	readonly id: string;
	readonly name: string;
	readonly tools: number;
}

export interface ScanOptions {
	readonly command: string;
	readonly args: string[];
	readonly env: Record<string, string>;
	readonly cwd?: string;
	readonly timeoutMs: number;
	/** Called with the process id once the process has started. */
	readonly onSpawn?: (pid: number) => void;
}

const CLIENT_VERSION = '1';
const EXIT_GRACE_MS = 2000;

interface RpcMessage {
	id?: number;
	result?: Record<string, unknown>;
	error?: { message?: string };
}

interface ToolEntry {
	_meta?: { connector_id?: unknown; connector_name?: unknown };
}

/** Lists the apps of a Codex account and how many tools each has, with no model call. */
export function scanCodexApps(options: ScanOptions): Promise<ScannedApp[]> {
	return new Promise((resolve, reject) => {
		const child = spawn(options.command, options.args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
		let settled = false;
		let exited = false;
		let buffer = '';
		let nextId = 1;
		const waiting = new Map<number, (message: RpcMessage) => void>();
		let outcome: { apps: ScannedApp[] } | { error: Error } | undefined;

		const timer = setTimeout(() => fail(new Error(`The Codex app scan timed out after ${options.timeoutMs} ms.`)), options.timeoutMs);
		let killTimer: NodeJS.Timeout | undefined;

		function settle(): void {
			if (settled || !outcome) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			clearTimeout(killTimer);
			if ('error' in outcome) {
				reject(outcome.error);
			} else {
				resolve(outcome.apps);
			}
		}

		function fail(error: Error): void {
			if (outcome) {
				return;
			}
			outcome = { error };
			if (exited) {
				settle();
				return;
			}
			child.kill();
			// A spawn failure never emits `exit`, so the failure is not held back for it.
			if (child.pid === undefined) {
				settle();
			}
		}

		function finish(apps: ScannedApp[]): void {
			if (outcome) {
				return;
			}
			outcome = { apps };
			child.stdin.end();
			killTimer = setTimeout(() => child.kill(), EXIT_GRACE_MS);
			if (exited) {
				settle();
			}
		}

		function write(message: Record<string, unknown>): void {
			child.stdin.write(`${JSON.stringify(message)}\n`);
		}

		function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
			const id = nextId++;
			return new Promise((ok, no) => {
				waiting.set(id, message => (message.error ? no(new Error(`Codex ${method} failed: ${message.error.message ?? 'unknown error'}`)) : ok(message.result ?? {})));
				write({ id, method, params });
			});
		}

		child.on('error', error => fail(new Error(`The Codex app scan could not start: ${error.message}`)));
		child.on('exit', code => {
			exited = true;
			if (!outcome) {
				outcome = { error: new Error(`Codex exited (code ${code ?? 'none'}) before it listed the apps.`) };
			}
			settle();
		});
		child.stdin.on('error', () => undefined);
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			buffer += chunk;
			let newline: number;
			while ((newline = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line) {
					continue;
				}
				try {
					const message = JSON.parse(line) as RpcMessage;
					if (message.id !== undefined) {
						waiting.get(message.id)?.(message);
						waiting.delete(message.id);
					}
				} catch {
					// Not a JSON-RPC line; the next one may be.
				}
			}
		});
		if (child.pid !== undefined) {
			options.onSpawn?.(child.pid);
		}

		void (async () => {
			await request('initialize', { clientInfo: { name: 'acp-hub', title: 'ACP Hub', version: CLIENT_VERSION }, capabilities: { experimentalApi: true, requestAttestation: false } });
			write({ method: 'initialized' });
			const [installed, status] = await Promise.all([request('app/installed', {}), request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly' })]);
			finish(groupApps(installed, status));
		})().catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
	});
}

function groupApps(installed: Record<string, unknown>, status: Record<string, unknown>): ScannedApp[] {
	const runtimeNames = new Map<string, string>();
	for (const app of Array.isArray(installed.apps) ? (installed.apps as { id?: unknown; runtimeName?: unknown }[]) : []) {
		if (typeof app.id === 'string' && typeof app.runtimeName === 'string') {
			runtimeNames.set(app.id, app.runtimeName);
		}
	}
	const found = new Map<string, { name?: string; tools: number }>();
	for (const server of Array.isArray(status.data) ? (status.data as { name?: unknown; tools?: Record<string, ToolEntry> | null }[]) : []) {
		if (server.name !== 'codex_apps') {
			continue;
		}
		for (const tool of Object.values(server.tools ?? {})) {
			const id = tool._meta?.connector_id;
			if (typeof id !== 'string') {
				continue;
			}
			const app = found.get(id) ?? { tools: 0 };
			app.tools += 1;
			if (!app.name && typeof tool._meta?.connector_name === 'string') {
				app.name = tool._meta.connector_name;
			}
			found.set(id, app);
		}
	}
	return [...found.entries()]
		.map(([id, app]) => ({ id, name: app.name ?? runtimeNames.get(id) ?? id, tools: app.tools }))
		.sort((a, b) => b.tools - a.tools);
}

const PLATFORM_PACKAGES: Record<string, string> = {
	'linux-x64': '@openai/codex-linux-x64',
	'linux-arm64': '@openai/codex-linux-arm64',
	'android-x64': '@openai/codex-linux-x64',
	'android-arm64': '@openai/codex-linux-arm64',
	'darwin-x64': '@openai/codex-darwin-x64',
	'darwin-arm64': '@openai/codex-darwin-arm64',
	'win32-x64': '@openai/codex-win32-x64',
	'win32-arm64': '@openai/codex-win32-arm64',
};

const TARGET_TRIPLES: Record<string, string> = {
	'linux-x64': 'x86_64-unknown-linux-musl',
	'linux-arm64': 'aarch64-unknown-linux-musl',
	'android-x64': 'x86_64-unknown-linux-musl',
	'android-arm64': 'aarch64-unknown-linux-musl',
	'darwin-x64': 'x86_64-apple-darwin',
	'darwin-arm64': 'aarch64-apple-darwin',
	'win32-x64': 'x86_64-pc-windows-msvc',
	'win32-arm64': 'aarch64-pc-windows-msvc',
};

/** The native `codex` program of the `@openai/codex` the adapter at `entryPath` installed, found the way that package's own launcher finds it. */
export function findCodexBinary(entryPath: string): string {
	const key = `${process.platform}-${process.arch}`;
	const platformPackage = PLATFORM_PACKAGES[key];
	const triple = TARGET_TRIPLES[key];
	if (!platformPackage || !triple) {
		throw new Error(`Codex has no program for ${process.platform} (${process.arch}).`);
	}
	const launcher = createRequire(entryPath).resolve('@openai/codex/bin/codex.js');
	const codexRoot = path.join(path.dirname(launcher), '..');
	let vendorRoot = path.join(codexRoot, 'vendor');
	try {
		vendorRoot = path.join(path.dirname(createRequire(launcher).resolve(`${platformPackage}/package.json`)), 'vendor');
	} catch {
		// The launcher falls back to a vendor folder inside the package itself.
	}
	const binary = path.join(vendorRoot, triple, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
	if (!existsSync(binary)) {
		throw new Error(`The Codex program is missing (${binary}). Reinstall the Codex agent.`);
	}
	return binary;
}
