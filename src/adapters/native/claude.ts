import * as path from 'node:path';
import type { AgentSettings, LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { TOOL_SERVER_NAME } from '../../core/toolServer';
import { booleanSetting } from '../settingValues';
import { mergeInto } from './merge';
import type { NativeHooks } from './hooks';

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
	} else if (booleanSetting(input.settings ?? {}, 'showThinking', true)) {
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

export const claudeNativeHooks: NativeHooks = { launch, mergeConfig, sessionParams };
