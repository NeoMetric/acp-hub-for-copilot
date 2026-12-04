import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { AgentSettings, LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { TOOL_SERVER_NAME } from '../../core/toolServer';
import { mergeInto } from './merge';
import type { NativeHooks } from './hooks';
import { claudeToolsOf, hasClaudeInit, runScan, type ScannedTools } from './toolScan';

/** The agent signs in with the account only, so key variables of the shell never reach it. */
const KEY_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/** How long the agent waits for one tool call the client runs; the limit exists only to bound a lost call. */
const TOOL_CALL_TIMEOUT_MS = 24 * 60 * 60_000;

function launch(ctx: LaunchContext): LaunchSpec {
	const env: Record<string, string> = {
		CLAUDE_AGENT_LOGS: path.join(ctx.storageDir, 'ahp', 'logs'),
	};
	return { command: process.execPath, args: [ctx.entryPath], env };
}

function mergeConfig(_settings: AgentSettings, env: Record<string, string>): Record<string, string> {
	const merged = { ...env };
	for (const name of KEY_VARIABLES) {
		delete merged[name];
	}
	// A tool call waits for the client to run the tool, which can take as long as the user needs. A value the user set is kept.
	merged.MCP_TOOL_TIMEOUT ??= String(TOOL_CALL_TIMEOUT_MS);
	merged.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ??= String(TOOL_CALL_TIMEOUT_MS);
	return merged;
}

function sessionParams(input: SessionParamsInput, tools: Record<string, unknown> = {}): Record<string, unknown> {
	const options: Record<string, unknown> = mergeInto({
		allowedTools: [`mcp__${TOOL_SERVER_NAME}__*`],
		settingSources: ['user', 'project', 'local'],
	}, tools);
	if (input.model) {
		options.model = input.model;
	}
	if (input.plugins?.length) {
		options.plugins = input.plugins.map(pluginPath => ({ type: 'local', path: pluginPath }));
	}
	if (input.ephemeral) {
		options.persistSession = false;
	} else {
		// Recent models leave the thinking text out of the stream unless asked.
		options.thinking = { type: 'adaptive', display: 'summarized' };
	}

	const claudeCode: Record<string, unknown> = { options };
	if (input.reportEachModelCall) {
		claudeCode.emitRawSDKMessages = [{ type: 'assistant' }];
	}

	const meta: Record<string, unknown> = { claudeCode };
	if (input.systemPromptAppend) {
		meta.systemPrompt = { append: input.systemPromptAppend };
	}
	return { _meta: meta };
}

/** The `claude` program the Agent SDK of the adapter at `entryPath` ships for this platform. */
export function findClaudeBinary(entryPath: string): string {
	const missing = (): Error => new Error('The Claude program is missing. Reinstall the Claude agent.');
	let program: string;
	try {
		// The SDK's exports leave out its package.json, so its main file is what can be found.
		const sdk = createRequire(entryPath).resolve('@anthropic-ai/claude-agent-sdk');
		const platformPackage = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
		program = path.join(path.dirname(platformPackage), process.platform === 'win32' ? 'claude.exe' : 'claude');
	} catch {
		throw missing();
	}
	if (!existsSync(program)) {
		throw missing();
	}
	return program;
}

/**
 * Runs `/context`, which Claude answers itself with no model call, and reads the tools its init message names.
 * It runs in the account's workspace and keeps no session, so it leaves nothing behind in the account.
 */
async function scanTools(ctx: LaunchContext, accountEnv: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<ScannedTools> {
	const program = findClaudeBinary(ctx.entryPath);
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !KEY_VARIABLES.includes(name)) {
			env[name] = value;
		}
	}
	Object.assign(env, accountEnv);
	const stdout = await runScan({
		command: program,
		args: ['-p', '/context', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', 'user,project,local'],
		env,
		cwd: ctx.workspaceFolder || undefined,
		timeoutMs,
		signal,
		done: hasClaudeInit,
	});
	const tools = claudeToolsOf(stdout);
	if (!tools) {
		throw new Error('Claude did not list its tools.');
	}
	return tools;
}

export const claudeNativeHooks: NativeHooks = { launch, mergeConfig, sessionParams, scanTools };
