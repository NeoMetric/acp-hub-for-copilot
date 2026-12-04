import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanToolsOf } from '../../../src/adapters/native';
import { findClaudeBinary } from '../../../src/adapters/native/claude';
import { claudeToolsOf, codexToolsOf, runScan } from '../../../src/adapters/native/toolScan';

const fixture = path.resolve(__dirname, '../../fixtures/fake-tool-cli.cjs');

function run(mode: string, out: string, options: { timeoutMs?: number; done?: (stdout: string) => boolean; signal?: AbortSignal } = {}): { result: Promise<string>; pid: () => number } {
	let pid = 0;
	const result = runScan({
		command: process.execPath,
		args: [fixture],
		env: { ...(process.env as Record<string, string>), FAKE_MODE: mode, FAKE_OUT: out },
		timeoutMs: options.timeoutMs ?? 5000,
		done: options.done,
		signal: options.signal,
		onSpawn: id => (pid = id),
	});
	return { result, pid: () => pid };
}

async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 80; i++) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	return false;
}

const INIT = JSON.stringify({
	type: 'system', subtype: 'init',
	tools: ['Bash', 'Read', 'mcp__claude_ai_Claude_Docs__read', 'mcp__claude_ai_Claude_Docs__query'],
	mcp_servers: [{ name: 'claude.ai Claude Docs', status: 'connected' }],
});

describe('runScan', () => {
	it('gives the output of a program that exits', async () => {
		const scan = run('print', 'one\ntwo\n');
		expect(await scan.result).toBe('one\ntwo\n');
		expect(await gone(scan.pid())).toBe(true);
	});

	it('stops a program as soon as its output is enough, and leaves no process', async () => {
		const scan = run('hold', `${INIT}\n`, { done: stdout => stdout.includes('"init"') });
		expect(await scan.result).toContain('"subtype":"init"');
		expect(await gone(scan.pid())).toBe(true);
	});

	it('times out a program that never finishes and leaves no process', async () => {
		const scan = run('stubborn', 'partial', { timeoutMs: 300 });
		await expect(scan.result).rejects.toThrow(/timed out/);
		expect(await gone(scan.pid())).toBe(true);
	});

	it('rejects at once when aborted and leaves no process', async () => {
		const aborter = new AbortController();
		const scan = run('hold', 'x', { timeoutMs: 30_000, signal: aborter.signal });
		await new Promise(resolve => setTimeout(resolve, 200));
		aborter.abort();
		await expect(scan.result).rejects.toThrow(/cancelled/);
		expect(await gone(scan.pid())).toBe(true);
	});

	it('rejects a program that fails, with its exit code', async () => {
		await expect(run('crash', '').result).rejects.toThrow(/code 3/);
	});
});

describe('claudeToolsOf', () => {
	it('reads the built-in tools and the MCP servers from the init line', () => {
		const stream = `${JSON.stringify({ type: 'system', subtype: 'hook_started' })}\n${INIT}\n`;
		expect(claudeToolsOf(stream)).toEqual({
			names: ['Bash', 'Read'],
			servers: [{ name: 'claude.ai Claude Docs', tools: ['query', 'read'] }],
		});
	});

	it('finds nothing without an init line, or with only part of one', () => {
		expect(claudeToolsOf(`${JSON.stringify({ type: 'result' })}\n`)).toBeUndefined();
		expect(claudeToolsOf(INIT.slice(0, 40))).toBeUndefined();
	});
});

describe('codexToolsOf', () => {
	it('lists the namespaced tools and the tools inside code mode', () => {
		const input = JSON.stringify([
			{
				type: 'additional_tools',
				tools: [
					{ type: 'namespace', name: 'functions', tools: [
						{ type: 'custom', name: 'exec', description: 'Runs code.\n### `apply_patch`\nPatches.\n### `exec_command`\nRuns.' },
						{ type: 'function', name: 'wait' },
					] },
					{ type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'sleep' }] },
					{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent' }] },
				],
			},
			{ type: 'message', role: 'developer', content: [] },
		]);
		expect(codexToolsOf(input)).toEqual({
			names: ['apply_patch', 'exec_command', 'functions.exec', 'functions.wait', 'clock.sleep', 'collaboration.spawn_agent'],
			servers: [],
		});
	});

	it('finds no tools in an input without them', () => {
		expect(codexToolsOf('[]')).toEqual({ names: [], servers: [] });
	});
});

describe('the agents\' tool scans', () => {
	it('Claude and Codex can list their tools; Antigravity cannot', () => {
		expect(scanToolsOf('claude')).toBeTypeOf('function');
		expect(scanToolsOf('codex')).toBeTypeOf('function');
		expect(scanToolsOf('google')).toBeUndefined();
	});

	it('both reject when the agent\'s program cannot be found', async () => {
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-scan-'));
		try {
			const ctx = { entryPath: path.join(storageDir, 'no-install', 'index.js'), installDir: '', storageDir, settings: {}, workspaceFolder: '' };
			await expect(scanToolsOf('claude')!(ctx as never, {}, 1000)).rejects.toThrow(/Reinstall the Claude agent/);
			await expect(scanToolsOf('codex')!(ctx as never, {}, 1000)).rejects.toThrow();
		} finally {
			fs.rmSync(storageDir, { recursive: true, force: true });
		}
	});
});

describe('findClaudeBinary', () => {
	it('finds the program the Agent SDK ships for this platform, from the adapter\'s entry', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bin-'));
		try {
			const modules = path.join(root, 'node_modules');
			const entry = path.join(modules, '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js');
			fs.mkdirSync(path.dirname(entry), { recursive: true });
			fs.writeFileSync(entry, '');
			// Shaped as the real package: its exports leave out package.json.
			const sdkDir = path.join(modules, '@anthropic-ai', 'claude-agent-sdk');
			fs.mkdirSync(sdkDir, { recursive: true });
			fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', type: 'module', main: 'sdk.mjs', exports: { '.': { types: './sdk.d.ts', default: './sdk.mjs' } } }));
			fs.writeFileSync(path.join(sdkDir, 'sdk.mjs'), '');
			const platformDir = path.join(modules, '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`);
			fs.mkdirSync(platformDir, { recursive: true });
			fs.writeFileSync(path.join(platformDir, 'package.json'), '{}');
			const program = path.join(platformDir, process.platform === 'win32' ? 'claude.exe' : 'claude');

			expect(() => findClaudeBinary(entry)).toThrow(/Reinstall the Claude agent/);
			fs.writeFileSync(program, '');
			expect(findClaudeBinary(entry)).toBe(program);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
