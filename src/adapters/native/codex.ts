import type { AgentSettings, LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { ensureCodexHome } from '../codexHome';
import { findCodexBinary, scanCodexApps, type ScannedApp } from './codexApps';
import { codexPluginSwitches, installCodexPlugins } from './codexPlugins';
import type { NativeHooks } from './hooks';
import { mergeInto } from './merge';
import { codexToolsOf, runScan, type ScannedTools } from './toolScan';

/** The agent signs in with the ChatGPT account only, so key variables of the shell never reach it. */
const KEY_VARIABLES = ['CODEX_API_KEY', 'OPENAI_API_KEY'];

function launch(ctx: LaunchContext): LaunchSpec {
	const env: Record<string, string> = {
		CODEX_HOME: ensureCodexHome(ctx.storageDir),
		// The config of that home names the bridge to give its calls more time; the adapter would otherwise leave that server out.
		DISABLE_MCP_CONFIG_FILTERING: 'true',
	};
	return { command: process.execPath, args: [ctx.entryPath], env };
}

/** The `CODEX_CONFIG` the user set; the adapter fails `session/new` outright on a value it cannot read, so it is refused here. */
function readUserConfig(existing: string | undefined): Record<string, unknown> {
	if (!existing) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(existing);
	} catch {
		throw new Error('The CODEX_CONFIG environment variable is not valid JSON. Fix it or remove it, then restart the Codex agent.');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('The CODEX_CONFIG environment variable is not a JSON object. Fix it or remove it, then restart the Codex agent.');
	}
	return parsed as Record<string, unknown>;
}

function mergeConfig(_settings: AgentSettings, env: Record<string, string>, tools: Record<string, unknown> = {}): Record<string, string> {
	const merged = { ...env };
	delete merged.ANTHROPIC_API_KEY;
	delete merged.MCP_TOOL_TIMEOUT;
	delete merged.CLAUDE_AGENT_LOGS;
	for (const name of Object.keys(merged)) {
		if (name.startsWith('CLAUDE_CODE_')) {
			delete merged[name];
		}
	}
	for (const name of KEY_VARIABLES) {
		delete merged[name];
	}

	// An unknown feature flag or app is ignored by the agent, so a name a CLI update dropped does no harm.
	const config = mergeInto(readUserConfig(merged.CODEX_CONFIG), tools);
	// Every model defaults to no reasoning summary, so the chat would show no thinking.
	config.model_reasoning_summary ??= 'concise';
	if (merged.CODEX_HOME) {
		Object.assign(config, codexPluginSwitches(merged.CODEX_HOME));
	}
	merged.CODEX_CONFIG = JSON.stringify(config);
	return merged;
}

/** Only `session/new` may carry a system prompt: `session/resume` and `session/fork` answer `-32602` for a session with no persisted rollout yet. */
function sessionParams(input: SessionParamsInput): Record<string, unknown> {
	if (!input.isNewSession || !input.systemPromptAppend) {
		return {};
	}
	return { systemPrompt: { mode: 'append', content: [{ type: 'text', text: input.systemPromptAppend }] } };
}

/** The environment of a scan: the hub's own, without key variables, with the account's home. */
function scanEnv(ctx: LaunchContext): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !KEY_VARIABLES.includes(name)) {
			env[name] = value;
		}
	}
	env.CODEX_HOME = ensureCodexHome(ctx.storageDir);
	return env;
}

/** Asks `codex app-server` of the account's home, so no turn is started. */
async function scanApps(ctx: LaunchContext, timeoutMs: number, signal?: AbortSignal): Promise<ScannedApp[]> {
	return scanCodexApps({ command: findCodexBinary(ctx.entryPath), args: ['app-server'], env: scanEnv(ctx), timeoutMs, signal });
}

/**
 * Reads the tools of the model input `codex debug prompt-input` builds locally, so no turn is started. It reads the
 * account's own config, without the hub's switched-off fragment, so a tool the user switched off is still listed.
 */
async function scanTools(ctx: LaunchContext, _accountEnv: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<ScannedTools> {
	const stdout = await runScan({ command: findCodexBinary(ctx.entryPath), args: ['debug', 'prompt-input'], env: scanEnv(ctx), cwd: ctx.workspaceFolder || undefined, timeoutMs, signal });
	return codexToolsOf(stdout);
}

function mcpInputOf(update: Readonly<Record<string, unknown>>): { server: string; tool: string; arguments?: unknown } | undefined {
	const meta = update._meta;
	if (typeof meta !== 'object' || meta === null || !('is_mcp_tool_call' in meta) || meta.is_mcp_tool_call !== true) {
		return undefined;
	}
	const input = update.rawInput;
	if (typeof input !== 'object' || input === null || !('server' in input) || !('tool' in input) || typeof input.server !== 'string' || typeof input.tool !== 'string') {
		return undefined;
	}
	return { server: input.server, tool: input.tool, ...('arguments' in input ? { arguments: input.arguments } : {}) };
}

function toolNameOf(update: Readonly<Record<string, unknown>>): string | undefined {
	if (typeof update.name === 'string') {
		return update.name;
	}
	const input = mcpInputOf(update);
	return input ? `mcp__${input.server}__${input.tool}` : undefined;
}

function toolUpdate(update: Record<string, unknown>): Record<string, unknown> {
	const input = mcpInputOf(update);
	return input ? { ...update, name: toolNameOf(update), kind: 'other', rawInput: input.arguments ?? {} } : update;
}

/** Codex takes no plugin with a session; it loads the ones in its home's plugin cache that its config switches on. */
function installPlugins(ctx: LaunchContext, folders: readonly string[]): boolean {
	return installCodexPlugins(ensureCodexHome(ctx.storageDir), folders);
}

export const codexNativeHooks: NativeHooks = {
	launch, mergeConfig, sessionParams, scanApps, scanTools, toolNameOf, toolUpdate, installPlugins, clientCapabilities: { subagents: {} },
};
