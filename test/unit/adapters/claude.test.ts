import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { accountAdapter, namedAdapter } from '../../../src/core/accounts';
import { describe, expect, it } from 'vitest';
import { claudeAdapter, modelCallUsageOf } from '../../../src/adapters/claude';
import { claudeUsage } from '../../../src/adapters/claudeUsage';
import type { AgentSettings, LaunchContext, SessionParamsInput } from '../../../src/core/adapter';
import { AGENT_BASE_IDENTITY } from '../../../src/core/toolServer';

const STORAGE = path.join('C:', 'Users', 'Zoë Müller', 'storage', 'claude');

function launchContext(settings: AgentSettings = {}): LaunchContext {
	return {
		entryPath: path.join('C:', 'Users', 'Zoë Müller', 'storage', 'claude', 'node_modules', 'claude-agent-acp', 'dist', 'index.js'),
		installDir: STORAGE,
		storageDir: STORAGE,
		settings,
		workspaceFolder: path.join('C:', 'My Projects', 'é'),
	};
}

const sessionInput: SessionParamsInput = { disableBuiltInTools: true, replaceSystemPrompt: false, reportEachModelCall: false, isNewSession: true };

describe('claudeAdapter', () => {
	it('names the tool of a tool call from its _meta', () => {
		expect(claudeAdapter.toolNameOf?.({ _meta: { claudeCode: { toolName: 'mcp__hub__run_in_terminal' } } })).toBe('mcp__hub__run_in_terminal');
		expect(claudeAdapter.toolNameOf?.({ title: 'Terminal' })).toBeUndefined();
	});

	it('is described by the registry and installs the pinned npm package', () => {
		expect(claudeAdapter.id).toBe('claude');
		expect(claudeAdapter.vendor).toBe('Claude Agent');
		expect(claudeAdapter.displayName).toBe('Claude Agent');
		expect(claudeAdapter.install).toEqual({
			kind: 'npm',
			packageName: '@agentclientprotocol/claude-agent-acp',
			version: '0.94.0',
			manifestDirectory: 'adapters/claude',
		});
		expect(claudeAdapter.usage).toBe(claudeUsage);
		expect(claudeAdapter.settings.map(setting => setting.key)).toEqual(['idleTimeoutSeconds', 'idleShutdownMinutes', 'dumpRequests', 'usageTool', 'toolSearch', 'defaultEffort', 'showThinking', 'replaceSystemPrompt', 'maxChatSessions']);
	});

	it('points an extra account at its own config folder', () => {
		const account = accountAdapter(claudeAdapter, 'claude-work', () => ({ id: 'claude-work', name: 'Work', prefix: 'claude-work', aliases: [] }));
		const ctx = { ...launchContext(), storageDir: 'C:/hub/agents/claude-work' };
		expect(account.launch(ctx).env.CLAUDE_CONFIG_DIR).toBe(path.join('C:/hub/agents/claude-work', 'claude-config'));
	});

	it('leaves the base adapter without a config folder; the account wrappers set it', () => {
		expect(claudeAdapter.launch(launchContext()).env.CLAUDE_CONFIG_DIR).toBeUndefined();
	});

	it('points the default account at its own config folder', () => {
		const named = namedAdapter(claudeAdapter, () => undefined);
		const ctx = { ...launchContext(), storageDir: 'C:/hub/accounts/claude' };
		expect(named.launch(ctx).env.CLAUDE_CONFIG_DIR).toBe(path.join('C:/hub/accounts/claude', 'claude-config'));
	});

	it('never reads a sign-in from the surrounding environment or ~/.claude', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-claude-'));
		const saved = process.env.CLAUDE_CONFIG_DIR;
		try {
			fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
			process.env.CLAUDE_CONFIG_DIR = dir;
			expect(claudeAdapter.signInCompleted!(0)).toBe(false);
		} finally {
			if (saved === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = saved; }
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('drops inherited Anthropic credentials for an extra account', () => {
		const account = accountAdapter(claudeAdapter, 'claude-work', () => ({ id: 'claude-work', name: 'Work', prefix: 'claude-work', aliases: [] }));
		expect(account.launch(launchContext()).unsetEnv).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
	});

	it('checks the sign-in of the folder it was given', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-claude-'));
		try {
			fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
			expect(claudeAdapter.signInCompleted!(0, { CLAUDE_CONFIG_DIR: dir })).toBe(true);
			expect(claudeAdapter.signInCompleted!(Date.now() + 60_000, { CLAUDE_CONFIG_DIR: dir })).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('lists its sign-in methods', () => {
		expect(claudeAdapter.auth).toEqual([
			{ kind: 'oauth-browser', label: 'Claude account (browser)', terminalCommand: ['--cli', 'auth', 'login'] },
		]);
	});

	it('advertises terminal sign-in and background tasks', () => {
		expect(claudeAdapter.clientCapabilities).toEqual({
			auth: { terminal: true },
			_meta: { jetbrains: { air: { version: 1, capabilities: ['asyncTasks'] } } },
		});
	});
});

describe('claude launch', () => {
	it('runs the adapter entry with node, in a path with spaces and é', () => {
		const ctx = launchContext();
		const spec = claudeAdapter.launch(ctx);

		expect(spec.command).toBe(process.execPath);
		expect(spec.args).toEqual([ctx.entryPath]);
		expect(spec.shell).toBeUndefined();
		expect(spec.env).toEqual({
			CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
			CLAUDE_AGENT_LOGS: path.join(STORAGE, 'logs'),
		});
	});

});

describe('claude mergeConfig', () => {
	it('adds the tool timeouts and keeps values the user set', () => {
		const merged = claudeAdapter.mergeConfig?.({}, { PATH: 'x', MCP_TOOL_TIMEOUT: '5000' });

		expect(merged?.MCP_TOOL_TIMEOUT).toBe('5000');
		expect(merged?.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe(String(24 * 60 * 60_000));
		expect(merged?.PATH).toBe('x');
	});

	it('sets tool search only when the user chose on or off', () => {
		const env = { ENABLE_TOOL_SEARCH: 'auto' };

		expect(claudeAdapter.mergeConfig?.({}, env).ENABLE_TOOL_SEARCH).toBe('auto');
		expect(claudeAdapter.mergeConfig?.({ toolSearch: 'default' }, {}).ENABLE_TOOL_SEARCH).toBeUndefined();
		expect(claudeAdapter.mergeConfig?.({ toolSearch: 'on' }, env).ENABLE_TOOL_SEARCH).toBe('true');
		expect(claudeAdapter.mergeConfig?.({ toolSearch: 'off' }, {}).ENABLE_TOOL_SEARCH).toBe('false');
	});

	it('never passes a key or token of the shell to the agent', () => {
		const merged = claudeAdapter.mergeConfig?.({}, { ANTHROPIC_API_KEY: 'sk-ant-shell', ANTHROPIC_AUTH_TOKEN: 'token', PATH: 'x' });

		expect(merged?.ANTHROPIC_API_KEY).toBeUndefined();
		expect(merged?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
		expect(merged?.PATH).toBe('x');
	});
});

describe('claude sessionParams', () => {
	it('keeps the tool search tool only when tool search is on', () => {
		const toolsOf = (settings?: AgentSettings) => (claudeAdapter.sessionParams?.({ ...sessionInput, settings }) as { _meta: { claudeCode: { options: { tools: unknown } } } })._meta.claudeCode.options.tools;

		expect(toolsOf()).toEqual([]);
		expect(toolsOf({ toolSearch: 'default' })).toEqual([]);
		expect(toolsOf({ toolSearch: 'off' })).toEqual([]);
		expect(toolsOf({ toolSearch: 'on' })).toEqual(['ToolSearch']);
	});

	describe('with the tool groups of a run', () => {
		const paramsOf = (builtInTools: string[], settings?: AgentSettings) => claudeAdapter.sessionParams?.({ ...sessionInput, builtInTools, settings }) as { _meta: { disableBuiltInTools: boolean; claudeCode: { options: { tools: unknown; allowedTools: unknown } } } };

		it('offers the tools of the enabled groups and leaves them to ask permission', () => {
			const params = paramsOf(['read', 'edit', 'subagent']);

			expect(params._meta.claudeCode.options.tools).toEqual(['Read', 'Edit', 'Write', 'NotebookEdit', 'Agent']);
			expect(params._meta.disableBuiltInTools).toBe(false);
			expect(params._meta.claudeCode.options.allowedTools).toEqual(['mcp__hub__*']);
		});

		it('adds the tool search tool when tool search is on', () => {
			expect(paramsOf(['read'], { toolSearch: 'on' })._meta.claudeCode.options.tools).toEqual(['Read', 'ToolSearch']);
		});

		it('offers no built-in tool for no group, and ignores a group it does not know', () => {
			const none = paramsOf([]);

			expect(none._meta.claudeCode.options.tools).toEqual([]);
			expect(none._meta.disableBuiltInTools).toBe(true);
			expect(paramsOf(['nope'])._meta.claudeCode.options.tools).toEqual([]);
		});

		it('declares the groups a run can enable, and native sub-agents', () => {
			expect(claudeAdapter.nativeSubagents).toBe(true);
			expect(claudeAdapter.toolGroups?.map(group => [group.id, group.category])).toEqual([
				['read', 'read'], ['search', 'search'], ['edit', 'edit'], ['shell', 'execute'], ['web', 'fetch'], ['subagent', 'subagent'], ['todo', 'other'],
			]);
		});
	});

	it('turns every built-in tool off and carries the system prompt', () => {
		const params = claudeAdapter.sessionParams?.({ ...sessionInput, systemPromptAppend: 'guidance', model: 'claude-x' });

		expect(params).toEqual({
			_meta: {
				disableBuiltInTools: true,
				systemPrompt: { append: 'guidance' },
				claudeCode: {
					options: {
						tools: [],
						allowedTools: ['mcp__hub__*'],
						strictMcpConfig: true,
						settingSources: [],
						thinking: { type: 'adaptive', display: 'summarized' },
						model: 'claude-x',
					},
				},
			},
		});
		expect(claudeAdapter.disableBuiltInTools?.({})).toBe(true);
	});

	it('keeps the transcript of a session unless it is ephemeral', () => {
		const optionsOf = (input: SessionParamsInput) => (claudeAdapter.sessionParams?.(input) as { _meta: { claudeCode: { options: Record<string, unknown> } } })._meta.claudeCode.options;

		expect(optionsOf(sessionInput)).not.toHaveProperty('persistSession');
		expect(optionsOf({ ...sessionInput, ephemeral: false })).not.toHaveProperty('persistSession');
		expect(optionsOf({ ...sessionInput, ephemeral: true }).persistSession).toBe(false);
	});

	it('puts plugin folders in the claude code options', () => {
		const optionsOf = (input: SessionParamsInput) => (claudeAdapter.sessionParams?.(input) as { _meta: { claudeCode: { options: Record<string, unknown> } } })._meta.claudeCode.options;

		expect(optionsOf({ ...sessionInput, plugins: ['C:/p1'] }).plugins).toEqual([{ type: 'local', path: 'C:/p1' }]);
		expect(optionsOf({ ...sessionInput, plugins: [] })).not.toHaveProperty('plugins');
		expect(optionsOf(sessionInput)).not.toHaveProperty('plugins');
	});

	it('asks for the thinking text on a chat session but not on an ephemeral one', () => {
		const optionsOf = (input: SessionParamsInput) => (claudeAdapter.sessionParams?.(input) as { _meta: { claudeCode: { options: Record<string, unknown> } } })._meta.claudeCode.options;

		expect(optionsOf(sessionInput).thinking).toEqual({ type: 'adaptive', display: 'summarized' });
		expect(optionsOf({ ...sessionInput, ephemeral: true })).not.toHaveProperty('thinking');
	});

	it('leaves the thinking text out when the setting is off', () => {
		const optionsOf = (input: SessionParamsInput) => (claudeAdapter.sessionParams?.(input) as { _meta: { claudeCode: { options: Record<string, unknown> } } })._meta.claudeCode.options;

		expect(optionsOf({ ...sessionInput, settings: { showThinking: false } })).not.toHaveProperty('thinking');
		expect(optionsOf({ ...sessionInput, settings: { showThinking: true } }).thinking).toEqual({ type: 'adaptive', display: 'summarized' });
	});

	it('replaces the Claude Code prompt with a string when the setting is on', () => {
		const replaced = claudeAdapter.sessionParams?.({ ...sessionInput, replaceSystemPrompt: true, systemPromptAppend: 'guidance' }) as { _meta: { systemPrompt: unknown } };

		expect(replaced._meta.systemPrompt).toBe('guidance');
	});

	it('allows only the hub tools', () => {
		const params = claudeAdapter.sessionParams?.(sessionInput) as { _meta: { claudeCode: { options: { allowedTools: unknown } } } };

		expect(params._meta.claudeCode.options.allowedTools).toEqual(['mcp__hub__*']);
	});

	// The agent treats an empty `_meta.systemPrompt` as no prompt and falls back to the Claude Code preset.
	it('replaces the prompt with no client text when a request has no prompt', () => {
		const bare = claudeAdapter.sessionParams?.({ ...sessionInput, replaceSystemPrompt: true }) as { _meta: { systemPrompt: unknown } };

		expect(bare._meta.systemPrompt).toBe(AGENT_BASE_IDENTITY);
		expect(bare._meta.systemPrompt).not.toMatch(/VS Code|Visual Studio|Copilot/);
	});

	it('offers the replace setting', () => {
		expect(claudeAdapter.settings.find(setting => setting.key === 'replaceSystemPrompt')).toMatchObject({ type: 'boolean', default: false });
	});

	it('asks for each model call only when the client wants them', () => {
		const withCalls = claudeAdapter.sessionParams?.({ ...sessionInput, reportEachModelCall: true }) as { _meta: { claudeCode: Record<string, unknown> } };
		const without = claudeAdapter.sessionParams?.(sessionInput) as { _meta: { claudeCode: Record<string, unknown>; systemPrompt?: unknown } };

		expect(withCalls._meta.claudeCode.emitRawSDKMessages).toEqual([{ type: 'assistant' }]);
		expect(without._meta.claudeCode.emitRawSDKMessages).toBeUndefined();
		expect(without._meta.systemPrompt).toBeUndefined();
	});
});

describe('claude modelCallUsage', () => {
	const call = (usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'assistant', message: { role: 'assistant', usage }, ...extra });

	it('reads the usage of one model call', () => {
		expect(modelCallUsageOf(call({
			input_tokens: 3,
			output_tokens: 20,
			cache_read_input_tokens: 900,
			cache_creation_input_tokens: 40,
			output_tokens_details: { thinking_tokens: 7 },
		}))).toMatchObject({
			inputTokens: 3,
			outputTokens: 20,
			cachedReadTokens: 900,
			cachedWriteTokens: 40,
			totalTokens: 963,
			reasoningOutputTokens: 7,
		});
	});

	it('ignores messages that carry no usage, and the calls of a subagent', () => {
		expect(modelCallUsageOf({ type: 'assistant' })).toBeUndefined();
		expect(modelCallUsageOf(undefined)).toBeUndefined();
		expect(modelCallUsageOf({ type: 'user', message: { usage: { input_tokens: 5 } } })).toBeUndefined();
		expect(modelCallUsageOf(call({ input_tokens: 5 }, { parent_tool_use_id: 'toolu_1' }))).toBeUndefined();
		expect(modelCallUsageOf(call({ input_tokens: 0, output_tokens: 0 }))).toBeUndefined();
	});

	it('counts a model call once however many content blocks repeat its usage', () => {
		const seen = new Set<string>();
		const block = { type: 'assistant', message: { id: 'msg_1', usage: { input_tokens: 3, cache_read_input_tokens: 900 } } };
		expect(modelCallUsageOf(block, seen)).toMatchObject({ inputTokens: 3, cachedReadTokens: 900 });
		expect(modelCallUsageOf(block, seen)).toBeUndefined();
		expect(modelCallUsageOf({ ...block, message: { ...block.message, id: 'msg_2' } }, seen)).toBeDefined();
	});

	it('answers only the _claude/sdkMessage notification, with the session it belongs to', () => {
		const seen = new Set<string>();
		const params = { sessionId: 's1', message: call({ input_tokens: 4 }) };

		expect(claudeAdapter.modelCallUsage?.('session/update', params, seen)).toBeUndefined();
		expect(claudeAdapter.modelCallUsage?.('_claude/sdkMessage', params, seen)).toMatchObject({ sessionId: 's1', usage: { inputTokens: 4 } });
		expect(claudeAdapter.modelCallUsage?.('_claude/sdkMessage', { sessionId: 's1', message: { type: 'user' } }, seen)).toEqual({ sessionId: 's1', usage: undefined });
	});
});

describe('claude usage', () => {
	it('reads the 5-hour and weekly windows from the /usage reply', async () => {
		const markdown = [
			'> Claude Max 5x subscription usage',
			'',
			'**5-hour limit** — **42%** · Resets Oct 20, 6:30 PM GMT+5:30',
			'**Weekly · All models** — **17.5%** · Resets Oct 24, 9:00 AM GMT+5:30',
			'',
		].join('\n');
		const reading = await claudeAdapter.usage?.read({ launch: launchContext(), askAgent: () => Promise.resolve(markdown) }, new AbortController().signal);

		expect(reading?.windows.map(window => [window.label, window.usedPercent])).toEqual([['5-hour', 42], ['Weekly', 17.5]]);
	});
});

describe('claude native subagents', () => {
	const agentCall = (rawInput: unknown, toolResponse?: unknown): Record<string, unknown> => ({
		sessionUpdate: 'tool_call', toolCallId: 'toolu_1', kind: 'think', title: 'Task', rawInput,
		_meta: { claudeCode: { toolName: 'Agent', ...(toolResponse === undefined ? {} : { toolResponse }) } },
	});

	it('names the Agent call a child\'s tool call belongs to', () => {
		expect(claudeAdapter.parentToolCallOf?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', _meta: { claudeCode: { toolName: 'Read', parentToolUseId: 'toolu_1' } } })).toBe('toolu_1');
		expect(claudeAdapter.parentToolCallOf?.({ sessionUpdate: 'tool_call', toolCallId: 'c2', _meta: { claudeCode: { toolName: 'Read' } } })).toBeUndefined();
		expect(claudeAdapter.parentToolCallOf?.({ sessionUpdate: 'tool_call', toolCallId: 'c3' })).toBeUndefined();
	});

	it('reads the name and model of an Agent call, preferring the resolved model', () => {
		const input = { description: 'List files', prompt: 'List them', model: 'haiku', run_in_background: false };

		expect(claudeAdapter.subagentOf?.(agentCall(input))).toEqual({ name: 'List files', model: 'haiku' });
		expect(claudeAdapter.subagentOf?.(agentCall(input, { resolvedModel: 'claude-haiku-4-5' }))).toEqual({ name: 'List files', model: 'claude-haiku-4-5' });
		expect(claudeAdapter.subagentOf?.(agentCall({}))).toEqual({});
	});

	it('reads the later updates of an Agent call, which do not name the tool, and its effort', () => {
		const update = { sessionUpdate: 'tool_call_update', toolCallId: 't1', rawInput: { description: 'List files', prompt: 'List them', model: 'haiku', effort: 'high' } };

		expect(claudeAdapter.subagentOf?.(update, 'Agent')).toEqual({ name: 'List files', model: 'haiku', reasoningEffort: 'high' });
		expect(claudeAdapter.subagentOf?.(update)).toBeUndefined();
		expect(claudeAdapter.subagentOf?.(update, 'Read')).toBeUndefined();
	});

	it('answers nothing for a call that is not an Agent call', () => {
		expect(claudeAdapter.subagentOf?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', rawInput: { description: 'x' }, _meta: { claudeCode: { toolName: 'Read' } } })).toBeUndefined();
		expect(claudeAdapter.subagentOf?.({ sessionUpdate: 'agent_message_chunk' })).toBeUndefined();
	});
});