import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../../src/adapters/claude';
import { codexAdapter } from '../../../src/adapters/codex';
import { ensureCodexHome } from '../../../src/adapters/codexHome';
import { manifestToAdapter } from '../../../src/adapters/generic';
import { googleAdapter } from '../../../src/adapters/google';
import { nativeAdapterOf } from '../../../src/adapters/native';
import { accountAdapter } from '../../../src/core/accounts';
import type { AgentAdapter, LaunchContext, SessionParamsInput } from '../../../src/core/adapter';

let storage: string;

beforeEach(() => {
	storage = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-native-'));
});

afterEach(() => {
	fs.rmSync(storage, { recursive: true, force: true });
});

const ctx = (): LaunchContext => ({ entryPath: 'C:/agents/x/entry.js', installDir: 'C:/agents/x', storageDir: storage, settings: {}, workspaceFolder: 'C:/ws' });

const input: SessionParamsInput = {
	systemPromptAppend: undefined,
	replaceSystemPrompt: false,
	model: 'm',
	disableBuiltInTools: true,
	builtInTools: [],
	plugins: ['C:/p'],
	reportEachModelCall: false,
	ephemeral: false,
	settings: {},
	isNewSession: true,
} as SessionParamsInput;

const native = (adapter: AgentAdapter): AgentAdapter => nativeAdapterOf(adapter) as AgentAdapter;
const optionsOf = (params: Record<string, unknown> | undefined): Record<string, unknown> =>
	((params as { _meta: { claudeCode: { options: Record<string, unknown> } } })._meta.claudeCode.options);

describe('native Claude profile', () => {
	it('runs with the CLI defaults', () => {
		const params = native(claudeAdapter).sessionParams?.(input) as { _meta: Record<string, unknown> };
		expect(optionsOf(params)).toEqual({
			allowedTools: ['mcp__hub__*'],
			settingSources: ['user', 'project', 'local'],
			model: 'm',
			plugins: [{ type: 'local', path: 'C:/p' }],
			thinking: { type: 'adaptive', display: 'summarized' },
		});
		expect(optionsOf(params)).not.toHaveProperty('tools');
		expect(optionsOf(params)).not.toHaveProperty('strictMcpConfig');
		expect(params._meta.disableBuiltInTools).toBeUndefined();
	});

	it('appends the system prompt and ignores a replacement', () => {
		const params = native(claudeAdapter).sessionParams?.({ ...input, systemPromptAppend: 'S', replaceSystemPrompt: true }) as { _meta: Record<string, unknown> };
		expect(params._meta.systemPrompt).toEqual({ append: 'S' });
	});

	it('does not persist an ephemeral session and asks for no thinking', () => {
		const options = optionsOf(native(claudeAdapter).sessionParams?.({ ...input, ephemeral: true }));
		expect(options.persistSession).toBe(false);
		expect(options).not.toHaveProperty('thinking');
	});

	it('reports each model call', () => {
		const params = native(claudeAdapter).sessionParams?.({ ...input, reportEachModelCall: true }) as { _meta: { claudeCode: Record<string, unknown> } };
		expect(params._meta.claudeCode.emitRawSDKMessages).toEqual([{ type: 'assistant' }]);
	});

	it('launches with its own log folder and keeps the agent memory on', () => {
		const env = native(claudeAdapter).launch(ctx()).env;
		expect(env).not.toHaveProperty('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
		expect(env.CLAUDE_AGENT_LOGS).toBe(path.join(storage, 'ahp', 'logs'));
	});

	it('drops the key, sets the tool timeouts and keeps the user ones', () => {
		const adapter = native(claudeAdapter);
		const day = String(24 * 60 * 60_000);
		expect(adapter.mergeConfig?.({}, { ANTHROPIC_API_KEY: 'k' })).toEqual({ MCP_TOOL_TIMEOUT: day, CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: day });
		expect(adapter.mergeConfig?.({}, { MCP_TOOL_TIMEOUT: '5', CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '6' })).toEqual({ MCP_TOOL_TIMEOUT: '5', CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '6' });
	});

	it('has no default mode and keeps the built-in tools', () => {
		const adapter = native(claudeAdapter);
		expect(adapter.defaultSessionMode).toBeUndefined();
		expect(adapter.disableBuiltInTools?.({})).toBe(false);
	});
});

describe('native Codex profile', () => {
	it('shares the updated runtime pin while keeping native tools and capabilities separate', () => {
		const adapter = native(codexAdapter);
		expect(adapter.install).toBe(codexAdapter.install);
		expect(adapter.install).toMatchObject({ version: '2.13.0', manifestDirectory: 'adapters/codex' });
		expect(adapter.disableBuiltInTools?.({})).toBe(false);
		expect(JSON.parse(codexAdapter.mergeConfig?.({}, {}).CODEX_CONFIG ?? '{}')).toMatchObject({ features: { shell_tool: false }, web_search: 'disabled' });
		expect(adapter.clientCapabilities).toHaveProperty('subagents');
		expect(codexAdapter.clientCapabilities).not.toHaveProperty('subagents');
	});
	it('recognizes structured MCP calls without changing the chat-completions adapter', () => {
		const update = { title: 'mcp.hub.task', rawInput: { server: 'hub', tool: 'task', arguments: { name: 'worker' } }, _meta: { is_mcp_tool_call: true } };
		expect(native(codexAdapter).toolNameOf?.(update)).toBe('mcp__hub__task');
		expect(codexAdapter.toolNameOf?.(update)).toBeUndefined();
		expect(native(codexAdapter).clientCapabilities).toMatchObject({ subagents: {} });
		expect(codexAdapter.clientCapabilities).not.toHaveProperty('subagents');
	});
	it('launches with its home and no initial mode', () => {
		const env = native(codexAdapter).launch(ctx()).env;
		expect(env.CODEX_HOME).toBe(ensureCodexHome(storage));
		expect(env.DISABLE_MCP_CONFIG_FILTERING).toBe('true');
		expect(env).not.toHaveProperty('INITIAL_AGENT_MODE');
	});

	it('adds only the reasoning summary to the user config', () => {
		const merged = native(codexAdapter).mergeConfig?.({}, { CODEX_CONFIG: '{"a":1}', OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_X: '1' });
		expect(merged).toEqual({ CODEX_CONFIG: '{"a":1,"model_reasoning_summary":"concise"}' });
	});

	it('refuses a CODEX_CONFIG that is not JSON with the chat path message', () => {
		const env = { CODEX_CONFIG: 'nope' };
		let expected = '';
		try {
			codexAdapter.mergeConfig?.({}, env);
		} catch (error) {
			expected = (error as Error).message;
		}
		expect(expected).not.toBe('');
		expect(() => native(codexAdapter).mergeConfig?.({}, env)).toThrow(expected);
	});

	it('sends the system prompt only for a new session', () => {
		const adapter = native(codexAdapter);
		expect(adapter.sessionParams?.({ ...input, systemPromptAppend: 'S' })).toEqual({ systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'S' }] } });
		expect(adapter.sessionParams?.({ ...input, systemPromptAppend: 'S', isNewSession: false })).toEqual({});
		expect(adapter.sessionParams?.(input)).toEqual({});
		expect(adapter.defaultSessionMode).toBeUndefined();
	});
});

describe('switched-off tools in the native profiles', () => {
	const codexConfig = (merged: Record<string, string> | undefined): unknown => JSON.parse(merged!.CODEX_CONFIG);

	it('Claude puts switched-off tools in the session options', () => {
		const options = optionsOf(nativeAdapterOf(claudeAdapter, () => ({ disallowedTools: ['WebFetch'] })).sessionParams?.(input));
		expect(options.disallowedTools).toEqual(['WebFetch']);
		expect(options.allowedTools).toEqual(['mcp__hub__*']);
	});

	it('Codex merges switches into the user\'s CODEX_CONFIG', () => {
		const adapter = nativeAdapterOf(codexAdapter, () => ({ features: { view_image: false }, apps: { c1: { enabled: false } } }));
		const merged = adapter.mergeConfig?.({}, { CODEX_CONFIG: '{"features":{"apps":true},"profile":"x"}' });
		expect(codexConfig(merged)).toEqual({
			features: { apps: true, view_image: false },
			apps: { c1: { enabled: false } },
			profile: 'x',
			model_reasoning_summary: 'concise',
		});
	});

	it('an empty fragment leaves the params as before', () => {
		expect(nativeAdapterOf(claudeAdapter, () => ({})).sessionParams?.({ ...input, systemPromptAppend: 'S' })).toEqual({
			_meta: {
				claudeCode: {
					options: {
						allowedTools: ['mcp__hub__*'],
						settingSources: ['user', 'project', 'local'],
						model: 'm',
						plugins: [{ type: 'local', path: 'C:/p' }],
						thinking: { type: 'adaptive', display: 'summarized' },
					},
				},
				systemPrompt: { append: 'S' },
			},
		});
		const codex = nativeAdapterOf(codexAdapter, () => ({}));
		expect(codex.mergeConfig?.({}, { CODEX_CONFIG: '{"a":1,"features":{"x":true}}' })?.CODEX_CONFIG).toBe('{"a":1,"features":{"x":true},"model_reasoning_summary":"concise"}');
		expect(codex.mergeConfig?.({}, {})?.CODEX_CONFIG).toBe('{"model_reasoning_summary":"concise"}');
	});

	it('shares no structure between the result and the fragment', () => {
		const fragment = { disallowedTools: ['A'], nested: { list: [1] } };
		const options = optionsOf(nativeAdapterOf(claudeAdapter, () => fragment).sessionParams?.(input));
		expect(options.disallowedTools).not.toBe(fragment.disallowedTools);
		expect(options.nested).not.toBe(fragment.nested);
		expect(options.nested).toEqual({ list: [1] });
	});

	it('calls an agent with no profile exactly as before', () => {
		const lengths: number[] = [];
		const base = {
			...manifestToAdapter({
				id: 'tiny', displayName: 'Tiny', settings: [], auth: [],
				install: { kind: 'existing-cli', command: 'tiny' }, launch: { args: ['acp'], env: {} },
			}),
			mergeConfig: (...args: unknown[]) => { lengths.push(args.length); return {}; },
			sessionParams: (...args: unknown[]) => { lengths.push(args.length); return {}; },
		} as unknown as AgentAdapter;
		const adapter = nativeAdapterOf(base, () => ({ disallowedTools: ['x'] }));
		adapter.mergeConfig?.({}, {});
		adapter.sessionParams?.(input);
		expect(lengths).toEqual([2, 1]);
	});

	it('passes a name the agent does not have through without error', () => {
		const options = optionsOf(nativeAdapterOf(claudeAdapter, () => ({ disallowedTools: ['NoSuchTool'] })).sessionParams?.(input));
		expect(options.disallowedTools).toEqual(['NoSuchTool']);
		const merged = nativeAdapterOf(codexAdapter, () => ({ features: { no_such_feature: false } })).mergeConfig?.({}, {});
		expect(codexConfig(merged)).toEqual({ features: { no_such_feature: false }, model_reasoning_summary: 'concise' });
	});

	it('reads the fragment on every call', () => {
		let fragment: Record<string, unknown> = {};
		const adapter = nativeAdapterOf(claudeAdapter, () => fragment);
		expect(optionsOf(adapter.sessionParams?.(input))).not.toHaveProperty('disallowedTools');
		fragment = { disallowedTools: ['Bash'] };
		expect(optionsOf(adapter.sessionParams?.(input)).disallowedTools).toEqual(['Bash']);
	});

	it('never presents client tools through the catalog on AHP', () => {
		for (const adapter of [googleAdapter, claudeAdapter, codexAdapter]) {
			expect(nativeAdapterOf(adapter, () => ({})).toolPresentation).toBeUndefined();
		}
	});

	it('always asks Claude for thinking text on AHP, whatever the chat-completions setting says', () => {
		const adapter = nativeAdapterOf(claudeAdapter, () => ({}));
		expect(optionsOf(adapter.sessionParams?.({ ...input, settings: { showThinking: false } })).thinking).toEqual({ type: 'adaptive', display: 'summarized' });
		expect(optionsOf(adapter.sessionParams?.({ ...input, ephemeral: true }))).not.toHaveProperty('thinking');
	});

	it('leaves Antigravity as it is', () => {
		const adapter = nativeAdapterOf(googleAdapter, () => ({ disallowedTools: ['x'] }));
		expect(adapter.sessionParams?.(input)).toEqual({});
	});
});

describe('native profile of an account and of other agents', () => {
	it('keeps the account folder, id and live name', () => {
		let name = 'Work';
		const account = accountAdapter(claudeAdapter, 'claude-2', () => ({ id: 'claude-2', name, prefix: 'claude-2', aliases: [] }));
		const adapter = native(account);
		const spec = adapter.launch(ctx());
		expect(spec.env.CLAUDE_CONFIG_DIR).toBe(path.join(storage, 'claude-config'));
		expect(spec.unsetEnv).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']));
		expect(adapter.id).toBe('claude-2');
		const before = adapter.displayName;
		name = 'Other';
		expect(adapter.displayName).not.toBe(before);
	});

	it('runs an agent with no profile with its own hooks and the CLI defaults', () => {
		const base = manifestToAdapter({
			id: 'tiny', displayName: 'Tiny', settings: [], auth: [],
			install: { kind: 'existing-cli', command: 'tiny' }, launch: { args: ['acp'], env: { A: '1' } },
		});
		const adapter = native(base);
		expect(adapter.launch(ctx()).command).toBe(base.launch(ctx()).command);
		expect(adapter.launch(ctx()).args).toEqual(base.launch(ctx()).args);
		expect(adapter.launch(ctx()).env).toMatchObject({ A: '1' });
		expect(adapter.defaultSessionMode).toBeUndefined();
		expect(adapter.disableBuiltInTools?.({})).toBe(false);
	});
});

describe('native Antigravity profile', () => {
	const settings = { useAgentBuiltInTools: false, replaceSystemPrompt: true };

	it('names no custom agent and writes none', () => {
		const gemini = path.join(storage, 'gemini');
		fs.mkdirSync(gemini);
		const previous = process.env.GEMINI_HOME;
		process.env.GEMINI_HOME = gemini;
		try {
			const spec = native(googleAdapter).launch({ ...ctx(), settings });
			expect(spec.args.some(argument => argument.startsWith('--agent='))).toBe(false);
			expect(fs.readdirSync(gemini)).toEqual([]);
			// The chat path still writes and names it for the same settings.
			expect(googleAdapter.launch({ ...ctx(), settings }).args.some(argument => argument.startsWith('--agent='))).toBe(true);
		} finally {
			if (previous === undefined) {
				delete process.env.GEMINI_HOME;
			} else {
				process.env.GEMINI_HOME = previous;
			}
		}
	});

	it('sends the system prompt as an append and nothing else', () => {
		const adapter = native(googleAdapter);
		expect(adapter.sessionParams?.({ ...input, systemPromptAppend: 'P', disableBuiltInTools: true })).toEqual({ _meta: { antigravity: { systemPrompt: { append: 'P' } } } });
		expect(adapter.sessionParams?.(input)).toEqual({});
		expect(adapter.defaultSessionMode).toBeUndefined();
		expect(adapter.disableBuiltInTools?.({})).toBe(false);
	});
});
