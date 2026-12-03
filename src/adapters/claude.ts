import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AcpTokenUsage } from '../core/protocol';
import type { AgentAdapter, AgentSettings, LaunchContext, LaunchSpec, SessionParamsInput, ToolGroupSpec } from '../core/adapter';
import { AGENT_BASE_IDENTITY, TOOL_SERVER_NAME } from '../core/toolServer';
import { nativeSessionPolicy } from '../core/nativeSessionPolicy';
import { REGISTRY, registryAgent } from '../core/registry';
import type { SessionPolicy } from '../core/sessionPolicy';
import { vendorOf } from '../core/vendors';
import { claudeModelPolicy } from './claudeModels';
import { claudeUsage } from './claudeUsage';
import { booleanSetting, stringSetting } from './settingValues';

const ID = 'claude';

/** How long the agent waits for one tool call that Copilot runs; the limit exists only to bound a call that is lost. */
const TOOL_CALL_TIMEOUT_MS = 24 * 60 * 60_000;

function launch(ctx: LaunchContext): LaunchSpec {
	const env: Record<string, string> = {
		// The memory of the chat belongs to the host, whose memory tool the agent reaches
		// over the bridge. The agent's own memory directory would be a second store that
		// the user never sees, so it is turned off.
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
		CLAUDE_AGENT_LOGS: path.join(ctx.storageDir, 'logs'),
	};
	return { command: process.execPath, args: [ctx.entryPath], env };
}

/** The agent signs in with the account only, so key variables of the shell never reach it. */
const KEY_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

function mergeConfig(settings: AgentSettings, env: Record<string, string>): Record<string, string> {
	const merged = { ...env };
	for (const name of KEY_VARIABLES) {
		delete merged[name];
	}
	// The agent gives up on a tool call after 60 seconds by default, but a call waits for
	// Copilot to run the tool, which can take as long as the user needs to answer a
	// question or approve a command. A value the user already set is kept.
	const toolSearch = stringSetting(settings, 'toolSearch', 'default');
	if (toolSearch === 'on' || toolSearch === 'off') {
		merged.ENABLE_TOOL_SEARCH = toolSearch === 'on' ? 'true' : 'false';
	}
	merged.MCP_TOOL_TIMEOUT ??= String(TOOL_CALL_TIMEOUT_MS);
	merged.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ??= String(TOOL_CALL_TIMEOUT_MS);
	return merged;
}

/**
 * The tool groups a run can enable, and the agent's tools each one stands for. The names were checked
 * against the installed agent (0.94.0): it no longer has `BashOutput` or `KillShell`; `TaskStop` ends
 * a background command now.
 */
const TOOL_GROUPS: ReadonlyArray<ToolGroupSpec & { readonly tools: readonly string[] }> = [
	{ id: 'read', label: 'Read files', category: 'read', tools: ['Read'] },
	{ id: 'search', label: 'Search files', category: 'search', tools: ['Grep', 'Glob'] },
	{ id: 'edit', label: 'Edit files', category: 'edit', tools: ['Edit', 'Write', 'NotebookEdit'] },
	{ id: 'shell', label: 'Run commands', category: 'execute', tools: ['Bash', 'TaskStop'] },
	{ id: 'web', label: 'Use the web', category: 'fetch', tools: ['WebFetch', 'WebSearch'] },
	{ id: 'subagent', label: 'Run sub-agents', category: 'subagent', tools: ['Agent'] },
	{ id: 'todo', label: 'Keep a to-do list', category: 'other', tools: ['TodoWrite'] },
];

/** The agent's tools for the enabled groups; a group id it does not know is ignored. */
function toolsOfGroups(groupIds: readonly string[]): string[] {
	return TOOL_GROUPS.filter(group => groupIds.includes(group.id)).flatMap(group => group.tools);
}

function sessionParams(input: SessionParamsInput): Record<string, unknown> {
	const searchTool = stringSetting(input.settings ?? {}, 'toolSearch', 'default') === 'on' ? ['ToolSearch'] : [];
	const claudeCodeOptions: Record<string, unknown> = {
		// An empty list removes every built-in tool; the adapter reads `disableBuiltInTools`
		// as a legacy shorthand for the same, so both are sent and neither can be dropped silently.
		// Tool search is the one exception: the agent loads every tool in full when its
		// search tool is missing, so turning tool search on keeps that one.
		// A run names the groups it enables, and those tools stay; they are not allowed ahead of
		// time, so each one asks for permission.
		tools: [...(input.builtInTools ? toolsOfGroups(input.builtInTools) : []), ...searchTool],
		allowedTools: [`mcp__${TOOL_SERVER_NAME}__*`],
		strictMcpConfig: true,
		settingSources: [],
	};
	if (input.model) {
		claudeCodeOptions.model = input.model;
	}
	if (input.plugins?.length) {
		claudeCodeOptions.plugins = input.plugins.map(path => ({ type: 'local', path }));
	}
	if (input.ephemeral) {
		// Otherwise every session, even a `/usage` read, leaves a transcript under `projects/` in the account's config folder (its CLAUDE_CONFIG_DIR).
		claudeCodeOptions.persistSession = false;
	} else if (booleanSetting(input.settings ?? {}, 'showThinking', true)) {
		// Recent models leave the thinking text out of the stream unless asked, so the chat would show none.
		claudeCodeOptions.thinking = { type: 'adaptive', display: 'summarized' };
	}

	const claudeCode: Record<string, unknown> = { options: claudeCodeOptions };
	if (input.reportEachModelCall) {
		// Without this the cache figures of a turn only arrive with its last
		// message; the agent then also sends each `assistant` message whole.
		claudeCode.emitRawSDKMessages = [{ type: 'assistant' }];
	}

	const meta: Record<string, unknown> = { disableBuiltInTools: input.builtInTools ? input.builtInTools.length === 0 : true, claudeCode };
	if (input.replaceSystemPrompt) {
		// A string replaces the Claude Code prompt; the agent keeps one line of its own identity.
		// A request without a prompt must not fall back to the preset, which the agent does for an empty string.
		meta.systemPrompt = input.systemPromptAppend || AGENT_BASE_IDENTITY;
	} else if (input.systemPromptAppend) {
		meta.systemPrompt = { append: input.systemPromptAppend };
	}
	return { _meta: meta };
}

/** The tool a `tool_call` is for, as the agent names it in the call's `_meta`. */
function toolNameOf(update: Readonly<Record<string, unknown>>): string | undefined {
	const toolName = ((update._meta as { claudeCode?: { toolName?: unknown } } | undefined)?.claudeCode)?.toolName;
	return typeof toolName === 'string' ? toolName : undefined;
}

function claudeMetaOf(update: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
	const meta = (update._meta as { claudeCode?: unknown } | undefined)?.claudeCode;
	return typeof meta === 'object' && meta !== null ? meta as Record<string, unknown> : undefined;
}

/** The `Agent` call a tool call of a native subagent belongs to. */
function parentToolCallOf(update: Readonly<Record<string, unknown>>): string | undefined {
	const parent = claudeMetaOf(update)?.parentToolUseId;
	return typeof parent === 'string' && parent !== '' ? parent : undefined;
}

/**
 * The name, model and effort of the subagent an `Agent` call starts; the model the agent resolved wins
 * over the one asked for. Only the call's first update names the tool, so later ones go by `toolName`.
 */
function subagentOf(update: Readonly<Record<string, unknown>>, toolName?: string): { name?: string; model?: string; reasoningEffort?: string } | undefined {
	const meta = claudeMetaOf(update);
	if ((meta?.toolName ?? toolName) !== 'Agent') {
		return undefined;
	}
	const input = update.rawInput as { description?: unknown; model?: unknown; effort?: unknown } | undefined;
	const resolved = (meta?.toolResponse as { resolvedModel?: unknown } | undefined)?.resolvedModel;
	const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;
	const name = text(input?.description);
	const model = text(resolved) ?? text(input?.model);
	const reasoningEffort = text(input?.effort);
	return { ...(name === undefined ? {} : { name }), ...(model === undefined ? {} : { model }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}
/**
 * Reads the token usage of one model call, from the raw `assistant` message the
 * agent sends when a session asks for its messages. `undefined` for anything
 * else, and for a call a subagent made, which is not part of the chat's own
 * conversation.
 */
export function modelCallUsageOf(message: unknown, seen?: Set<string>): AcpTokenUsage | undefined {
	const raw = message as { type?: unknown; parent_tool_use_id?: unknown; message?: { id?: unknown; usage?: Record<string, unknown> } } | undefined;
	if (!raw || raw.type !== 'assistant' || raw.parent_tool_use_id) {
		return undefined;
	}

	// The agent sends one message per content block of a call, each repeating the call's usage.
	const id = raw.message?.id;
	if (seen && typeof id === 'string') {
		if (seen.has(id)) {
			return undefined;
		}
		seen.add(id);
	}

	const usage = raw.message?.usage;
	if (!usage || typeof usage !== 'object') {
		return undefined;
	}

	const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
	const inputTokens = count(usage.input_tokens);
	const outputTokens = count(usage.output_tokens);
	const cachedReadTokens = count(usage.cache_read_input_tokens);
	const cachedWriteTokens = count(usage.cache_creation_input_tokens);
	const totalTokens = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
	if (totalTokens === 0) {
		return undefined;
	}

	const details = usage.output_tokens_details as { thinking_tokens?: unknown } | undefined;
	return {
		inputTokens,
		outputTokens,
		cachedReadTokens,
		cachedWriteTokens,
		totalTokens,
		reasoningOutputTokens: typeof details?.thinking_tokens === 'number' ? details.thinking_tokens : undefined,
	};
}

function modelCallUsage(method: string, params: unknown, seen: Set<string>): { sessionId: string; usage?: AcpTokenUsage } | undefined {
	if (method !== '_claude/sdkMessage') {
		return undefined;
	}
	const notification = params as { sessionId?: string; message?: unknown } | undefined;
	const sessionId = notification?.sessionId ?? '';
	return { sessionId, usage: modelCallUsageOf(notification?.message, seen) };
}

/** The login program stays open after it succeeds, so a rewritten credentials file is what says it is done. */
function signInCompleted(startedAt: number, env?: Record<string, string>): boolean {
	const directory = env?.CLAUDE_CONFIG_DIR;
	if (!directory) {
		return false;
	}
	try {
		return fs.statSync(path.join(directory, '.credentials.json')).mtimeMs >= startedAt;
	} catch {
		return false;
	}
}

const registry = registryAgent(ID);

/**
 * Claude reuses a stored conversation by forking it whenever a chat is copied or edited, and it takes
 * a changed tool list in place instead of needing a new session.
 */
const sessionPolicy: SessionPolicy = {
	...nativeSessionPolicy,
	planContinuation: () => ({ how: 'fork-native' }),
	toolsChangedAction: () => 'list-changed',
};

export const claudeAdapter: AgentAdapter = {
	id: ID,
	displayName: registry.displayName,
	exampleModels: registry.exampleModels,
	vendor: vendorOf(ID),
	install: { kind: 'npm', packageName: '@agentclientprotocol/claude-agent-acp', version: '0.94.0', manifestDirectory: 'adapters/claude' },
	launch,
	auth: [
		// Only the start of the command is declared: the agent advertises the rest
		// (`--claudeai`, `--console`) and `terminalMethodsFrom` accepts what begins like this.
		{ kind: 'oauth-browser', label: 'Claude account (browser)', terminalCommand: ['--cli', 'auth', 'login'] },
	],
	settings: [...REGISTRY.commonSettings, ...registry.settings],
	modelPolicy: claudeModelPolicy,
	usage: claudeUsage,
	sessionPolicy,
	signInCompleted,
	// The login program also opens a second sign-in page itself, through the command `BROWSER` names, and
	// ignores whether that worked. `true` does nothing (or is missing, on Windows), so only the printed page opens.
	backgroundLoginEnv: { BROWSER: 'true' },
	accounts: {
		environment: dir => ({ CLAUDE_CONFIG_DIR: path.join(dir, 'claude-config') }),
		inheritedCredentials: KEY_VARIABLES,
	},
	disableBuiltInTools: () => true,
	toolGroups: TOOL_GROUPS,
	nativeSubagents: true,
	mergeConfig,
	sessionParams,
	toolNameOf,
	parentToolCallOf,
	subagentOf,
	clientCapabilities: {
		// Advertised so the agent lists its terminal sign-in methods; terminal methods themselves stay disabled.
		auth: { terminal: true },
		// Makes the agent report its background commands and tasks, so a chat that
		// still has one running is not released as idle.
		_meta: { jetbrains: { air: { version: 1, capabilities: ['asyncTasks'] } } },
	},
	modelCallUsage,
};
