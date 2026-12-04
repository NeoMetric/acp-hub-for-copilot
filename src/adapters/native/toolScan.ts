import { spawn } from 'node:child_process';
import { TOOL_SERVER_NAME } from '../../core/toolServer';
import { killProcessTree } from './codexApps';

/** The tools an agent reports of itself: its built-in tools, and the tools of each MCP server of its own. */
export interface ScannedTools {
	names: string[];
	servers: Array<{ name: string; tools: string[] }>;
}

export interface RunScanOptions {
	readonly command: string;
	readonly args: string[];
	readonly env: Record<string, string>;
	readonly cwd?: string;
	readonly timeoutMs: number;
	/** Aborting ends the run at once and removes the process. */
	readonly signal?: AbortSignal;
	/** Whether the output so far is enough; the run then ends without waiting for the program to exit. */
	readonly done?: (stdout: string) => boolean;
	/** Called with the process id once the process has started. */
	readonly onSpawn?: (pid: number) => void;
	/** Removes a process and its children on Windows; `fallback` kills the process alone. A seam for tests. */
	readonly killTree?: (pid: number, fallback: () => void) => void;
}

const KILL_GRACE_MS = 2000;

/** Runs a program that prints what it has and gives its output; the process never outlives the run. */
export function runScan(options: RunScanOptions): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(options.command, options.args, { env: options.env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		let settled = false;
		let exited = false;
		let stdout = '';
		let stderr = '';

		const timer = setTimeout(() => fail(new Error(`The tool scan timed out after ${options.timeoutMs} ms.`)), options.timeoutMs);
		timer.unref();
		const onAbort = (): void => fail(new Error('The tool scan was cancelled.'));

		function settle(): boolean {
			if (settled) {
				return false;
			}
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
			return true;
		}

		function stop(): void {
			if (exited || child.pid === undefined) {
				return;
			}
			if (process.platform === 'win32') {
				(options.killTree ?? killProcessTree)(child.pid, () => child.kill());
				return;
			}
			child.kill();
			setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
		}

		function fail(error: Error): void {
			if (settle()) {
				reject(error);
				stop();
			}
		}

		function finish(): void {
			if (settle()) {
				resolve(stdout);
				stop();
			}
		}

		child.on('error', error => fail(new Error(`The tool scan could not start: ${error.message}`)));
		child.on('exit', () => {
			exited = true;
		});
		// 'close' comes once the output is read to its end, which 'exit' does not wait for.
		child.on('close', code => {
			if (code === 0) {
				finish();
			} else {
				const reason = stderr.trim().split('\n').at(-1)?.trim();
				fail(new Error(`The tool scan exited (code ${code ?? 'none'})${reason ? `: ${reason}` : '.'}`));
			}
		});
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdout += chunk;
			if (options.done?.(stdout)) {
				finish();
			}
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderr = (stderr + chunk).slice(-2000);
		});
		if (child.pid !== undefined) {
			options.onSpawn?.(child.pid);
		}
		if (options.signal?.aborted) {
			onAbort();
		} else {
			options.signal?.addEventListener('abort', onAbort, { once: true });
		}
	});
}

/** The `system/init` message of Claude's stream-json output, once a whole line of it has arrived. */
function claudeInitOf(stdout: string): { tools?: unknown; mcp_servers?: unknown } | undefined {
	for (const line of stdout.split('\n')) {
		if (!line.trim()) {
			continue;
		}
		try {
			const message = JSON.parse(line) as { type?: unknown; subtype?: unknown; tools?: unknown; mcp_servers?: unknown };
			if (message.type === 'system' && message.subtype === 'init') {
				return message;
			}
		} catch {
			// A line still arriving, or one that is not JSON.
		}
	}
	return undefined;
}

/** Whether Claude's output holds its init message yet. */
export function hasClaudeInit(stdout: string): boolean {
	return claudeInitOf(stdout) !== undefined;
}

/** The tools Claude's init message names; its MCP tools (`mcp__<server>__<tool>`) are grouped under the server's own name. */
export function claudeToolsOf(stdout: string): ScannedTools | undefined {
	const init = claudeInitOf(stdout);
	if (!init) {
		return undefined;
	}
	const tools = Array.isArray(init.tools) ? init.tools.filter((tool): tool is string => typeof tool === 'string') : [];
	const labels = new Map<string, string>();
	for (const server of Array.isArray(init.mcp_servers) ? init.mcp_servers as Array<{ name?: unknown }> : []) {
		if (typeof server.name === 'string') {
			// Claude names a server's tools after the server with every other character made an underscore.
			labels.set(server.name.replace(/[^a-zA-Z0-9_-]/g, '_'), server.name);
		}
	}
	const servers = new Map<string, string[]>();
	const names: string[] = [];
	for (const tool of tools) {
		const split = tool.startsWith('mcp__') ? tool.indexOf('__', 5) : -1;
		if (split < 0) {
			names.push(tool);
			continue;
		}
		const server = tool.slice(5, split);
		if (server === TOOL_SERVER_NAME) {
			continue;
		}
		const label = labels.get(server) ?? server;
		servers.set(label, [...(servers.get(label) ?? []), tool.slice(split + 2)]);
	}
	return { names, servers: [...servers].map(([name, serverTools]) => ({ name, tools: serverTools.sort() })) };
}

/**
 * The tools of the model input `codex debug prompt-input` prints: each namespace's tools as `namespace.tool`,
 * and the tools code mode runs inside a tool, which its description lists as `` ### `name` `` headings.
 */
export function codexToolsOf(json: string): ScannedTools {
	let items: unknown;
	try {
		items = JSON.parse(json);
	} catch {
		throw new Error('Codex printed no readable model input.');
	}
	const names: string[] = [];
	for (const item of Array.isArray(items) ? items as Array<{ type?: unknown; tools?: unknown }> : []) {
		if (item.type !== 'additional_tools' || !Array.isArray(item.tools)) {
			continue;
		}
		for (const tool of item.tools as Array<{ name?: unknown; type?: unknown; tools?: unknown }>) {
			const namespace = typeof tool.name === 'string' ? tool.name : String(tool.type);
			if (!Array.isArray(tool.tools)) {
				names.push(namespace);
				continue;
			}
			for (const inner of tool.tools as Array<{ name?: unknown; type?: unknown; description?: unknown }>) {
				if (typeof inner.description === 'string') {
					names.push(...[...inner.description.matchAll(/^### `([^`]+)`/gm)].map(match => match[1]));
				}
				names.push(`${namespace}.${typeof inner.name === 'string' ? inner.name : String(inner.type)}`);
			}
		}
	}
	return { names, servers: [] };
}
