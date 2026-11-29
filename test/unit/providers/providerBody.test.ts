import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { bodyOf, providerBodyOf } from '../../../src/hosts/vscode/requestMapping';
import { streamChat, type WireEvent } from '../../../src/hosts/vscode/serverClient';
import { changedAgents, offeredIn } from '../../../src/sidebar/agentChanges';
import type { ControlState, ProviderCardState } from '../../../src/ui/messages';
import { assistant, system, toolCall, toolResult, user } from '../messages';

const MODEL = { id: 'deepseek-v4::agent' } as unknown as vscode.LanguageModelChatInformation;
const PROMPT = { replace: false, files: [] };

function optionsOf(tools: readonly unknown[] = []): vscode.ProvideLanguageModelChatResponseOptions {
	return { modelOptions: {}, tools, toolMode: 1 } as unknown as vscode.ProvideLanguageModelChatResponseOptions;
}

interface Body {
	model: string;
	stream: boolean;
	stream_options: unknown;
	messages: Array<{ role: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
	tools?: unknown[];
	acp: Record<string, unknown>;
}

const HOST_SYSTEM = 'You are Copilot, an AI assistant.\n<environment_info>\nThe user\'s OS is Windows\n</environment_info>';

describe('providerBodyOf', () => {
	it('builds a provider body with the whole prompt and no hub sections', () => {
		const body = providerBodyOf(MODEL, 'opencode-work', [system(HOST_SYSTEM), user('hi')], optionsOf(), 'C:/w') as Body;

		expect(body.model).toBe('opencode-work/deepseek-v4');
		expect(body.stream).toBe(true);
		expect(body.stream_options).toEqual({ include_usage: true });
		expect(body.messages[0]).toEqual({ role: 'system', content: expect.stringContaining('You are Copilot') });
		expect(body.messages[0].content).toContain('<environment_info>');
		expect(Object.keys(body.acp).sort()).toEqual(['account', 'chatId', 'cwd', 'sessionKey']);
		expect(body.acp).toEqual({ account: 'opencode-work', chatId: expect.any(String), sessionKey: expect.any(String), cwd: expect.any(String) });
		expect(JSON.stringify(body)).not.toMatch(/MCP server|"hub"/);
	});

	it('keeps the chat context inside the user message', () => {
		const text = '<context>\nThe current date is today.\n</context>\n<userRequest>\nfix it\n</userRequest>';
		const body = providerBodyOf(MODEL, 'p-x', [user(text)], optionsOf(), 'C:/w') as Body;

		expect(body.messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text }] });
	});

	it('names the account by its key', () => {
		const body = providerBodyOf(MODEL, 'opencode-k1', [user('hi')], optionsOf(), 'C:/w') as Body;

		expect(body.acp.account).toBe('opencode-k1');
		expect(body.model).toBe('opencode-k1/deepseek-v4');
	});

	it('maps tools, calls and results as the agent body does', () => {
		const messages = [user('go'), assistant('ok', toolCall('c1', 'read')), user(toolResult('c1'))];
		const tools = [{ name: 'read', description: 'Reads', inputSchema: { type: 'object' } }];
		const provider = providerBodyOf(MODEL, 'p-x', messages, optionsOf(tools), 'C:/w') as Body;
		const agent = bodyOf(MODEL, 'p-x', messages, optionsOf(tools), 'C:/w', PROMPT) as Body;

		expect(provider.messages).toEqual(agent.messages);
		expect(provider.tools).toEqual(agent.tools);
	});

	it('leaves bodyOf for agents unchanged', () => {
		const body = bodyOf(MODEL, 'claude', [user('hi')], optionsOf(), 'C:/w', PROMPT) as Body;

		expect(body.model).toBe('claude/deepseek-v4');
		expect(body.acp.account).toBe('claude');
		expect(body.acp).toHaveProperty('label');
		expect(body.acp).toHaveProperty('workspaceFolders');
	});
});

describe('reading thinking', () => {
	afterEach(() => vi.unstubAllGlobals());

	async function eventsOfDeltas(deltas: object[]): Promise<WireEvent[]> {
		const sse = [...deltas.map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`), 'data: [DONE]\n\n'].join('');
		vi.stubGlobal('fetch', async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
		const events: WireEvent[] = [];
		await streamChat({ baseUrl: 'http://127.0.0.1:1' } as never, {}, new AbortController().signal, event => events.push(event));
		return events;
	}

	it('reads delta.reasoning as thinking too', async () => {
		expect(await eventsOfDeltas([{ reasoning: 'r' }])).toEqual([{ type: 'thought', text: 'r' }]);
	});

	it('reads reasoning_content alone when a delta carries both', async () => {
		expect(await eventsOfDeltas([{ reasoning_content: 'a', reasoning: 'a' }])).toEqual([{ type: 'thought', text: 'a' }]);
	});
});

const card = (overrides: Partial<ProviderCardState> = {}): ProviderCardState => ({
	id: 'opencode-work', type: 'opencode-go', typeName: 'OpenCode Go', label: 'Work', prefix: 'opencode-work', aliases: [], displayName: 'OpenCode Go · Work', vendor: 'OpenCode Go · Work',
	enabled: true, baseUrl: '', defaultBaseUrl: '', headers: {}, hasKey: true, keyStatus: 'ok', modelCount: 1,
	usage: {} as never, ...overrides,
});
const stateOf = (...providers: ProviderCardState[]): ControlState => ({ agents: [], providers } as unknown as ControlState);

describe('a provider in the sidebar state', () => {
	it('is offered only when enabled with a key', () => {
		expect(offeredIn(stateOf(card()), 'opencode-work')).toBe(true);
		expect(offeredIn(stateOf(card({ enabled: false })), 'opencode-work')).toBe(false);
		expect(offeredIn(stateOf(card({ hasKey: false })), 'opencode-work')).toBe(false);
		expect(offeredIn(stateOf(), 'opencode-work')).toBe(false);
	});

	it('is reported changed when added, switched, keyed or removed', () => {
		const on = stateOf(card());
		expect(changedAgents(stateOf(), on)).toEqual(['opencode-work']);
		expect(changedAgents(on, on)).toEqual([]);
		expect(changedAgents(on, stateOf(card({ enabled: false })))).toEqual(['opencode-work']);
		expect(changedAgents(on, stateOf(card({ hasKey: false })))).toEqual(['opencode-work']);
		expect(changedAgents(on, stateOf())).toEqual(['opencode-work']);
	});
});
