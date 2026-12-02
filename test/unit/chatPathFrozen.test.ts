import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude';
import { codexAdapter } from '../../src/adapters/codex';
import { accountAdapter, namedAdapter } from '../../src/core/accounts';
import type { AgentAdapter, LaunchContext, SessionParamsInput } from '../../src/core/adapter';

// Records what the chat-completions path launches and sends, so later work can prove it did not change.

let storage: string;

beforeEach(() => {
	storage = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-frozen-'));
});

afterEach(() => {
	fs.rmSync(storage, { recursive: true, force: true });
});

const variants = (value: string): string[] => [value, value.replace(/\\/g, '/'), value.replace(/\//g, '\\')];

// Swaps machine-specific paths for stable tokens, in every string of the value.
function normalise<T>(value: T): T {
	const pairs: Array<[string, string]> = [];
	for (const [real, token] of [[storage, '<storage>'], [process.execPath, '<node>']] as const) {
		for (const form of new Set(variants(real))) {
			pairs.push([form, token]);
		}
	}
	pairs.sort((a, b) => b[0].length - a[0].length);
	const clean = (text: string): string => pairs.reduce((acc, [from, to]) => acc.split(from).join(to), text);
	const walk = (item: unknown): unknown => {
		if (typeof item === 'string') {
			return clean(item);
		}
		if (Array.isArray(item)) {
			return item.map(walk);
		}
		if (item && typeof item === 'object') {
			return Object.fromEntries(Object.entries(item).map(([key, inner]) => [clean(key), walk(inner)]));
		}
		return item;
	};
	return walk(value) as T;
}

const sessionBase: SessionParamsInput = {
	systemPromptAppend: 'S',
	replaceSystemPrompt: false,
	model: 'm',
	disableBuiltInTools: true,
	builtInTools: [],
	plugins: ['C:/p'],
	reportEachModelCall: true,
	ephemeral: false,
	settings: {},
	isNewSession: true,
} as SessionParamsInput;

const env = { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', CLAUDE_CODE_X: '1', CODEX_CONFIG: '{"a":1}' };

const adapters: Array<[string, () => AgentAdapter]> = [
	['claudeAdapter', () => claudeAdapter],
	['codexAdapter', () => codexAdapter],
	['namedAdapter(claude)', () => namedAdapter(claudeAdapter, () => ({ id: 'claude', name: '', prefix: 'claude', aliases: [] }))],
	['accountAdapter(claude-2)', () => accountAdapter(claudeAdapter, 'claude-2', () => ({ id: 'claude-2', name: 'Work', prefix: 'claude-2', aliases: [] }))],
];

describe.each(adapters)('%s on the chat-completions path', (_name, make) => {
	const context = (): LaunchContext => ({ entryPath: 'C:/agents/x/entry.js', installDir: 'C:/agents/x', storageDir: storage, settings: {}, workspaceFolder: 'C:/ws' });

	it('launch', () => {
		expect(normalise(make().launch(context()))).toMatchSnapshot();
	});

	it('mergeConfig', () => {
		const adapter = make();
		expect(normalise(adapter.mergeConfig?.({}, env))).toMatchSnapshot();
		expect(normalise(adapter.mergeConfig?.({ toolSearch: 'on', maxContextWindow: true } as never, env))).toMatchSnapshot();
	});

	it('sessionParams', () => {
		const adapter = make();
		expect(normalise(adapter.sessionParams?.(sessionBase))).toMatchSnapshot();
		expect(normalise(adapter.sessionParams?.({ ...sessionBase, builtInTools: ['read', 'shell'] }))).toMatchSnapshot();
		expect(normalise(adapter.sessionParams?.({ ...sessionBase, replaceSystemPrompt: true }))).toMatchSnapshot();
	});

	it('defaultSessionMode and disableBuiltInTools', () => {
		const adapter = make();
		expect({ defaultSessionMode: adapter.defaultSessionMode, disableBuiltInTools: adapter.disableBuiltInTools?.({}) }).toMatchSnapshot();
	});
});
