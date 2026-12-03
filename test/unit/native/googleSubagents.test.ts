import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { childIdIn, findChild, googleSubagents, isStopped, parseSteps } from '../../../src/adapters/native/googleSubagents';

type Call = Record<string, string>;

/** A model step as `agy acp` writes it: each argument JSON-encoded. */
function planner(...calls: Call[]): string {
	const toolCalls = calls.map(args => ({
		name: 'invoke_subagent',
		args: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)])),
	}));
	return JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: toolCalls });
}

function created(id: string): string {
	const content = `Created the following subagent:\n{\n  "conversationId":  "${id}",\n  "logAbsoluteUri": "file:///x"\n}`;
	return JSON.stringify({ type: 'GENERIC', status: 'DONE', content });
}

function reply(text: string): string {
	return JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: text });
}

const a: Call = { Prompt: 'Call send_message to your parent with the text PONG, then stop.', Role: 'Pinger', TypeName: 'research' };
const b: Call = { Prompt: 'Read package.json', Role: 'Reader', TypeName: 'research' };

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-google-subagents-'));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe('Antigravity subagents in the transcript', () => {
	it('finds the child that follows the matching call', () => {
		const steps = parseSteps([planner(a), created('c1')].join('\n'));
		expect(childIdIn(steps, a, new Set())).toBe('c1');
	});

	it('gives calls with identical arguments their children in step order', () => {
		const steps = parseSteps([planner(a, a), created('c1'), created('c2')].join('\n'));
		expect(childIdIn(steps, a, new Set())).toBe('c1');
		expect(childIdIn(steps, a, new Set(['c1']))).toBe('c2');
	});

	it('ignores a call with other arguments', () => {
		const steps = parseSteps([planner(a), created('c1')].join('\n'));
		expect(childIdIn(steps, b, new Set())).toBeUndefined();
	});

	it('waits for a transcript written after the call completes', async () => {
		const file = path.join(root, 'transcript.jsonl');
		setTimeout(() => fs.writeFileSync(file, [planner(a), created('c1')].join('\n') + '\n'), 30);
		await expect(findChild(file, a, new Set(), { attempts: 10, delayMs: 10 })).resolves.toBe('c1');
		await expect(findChild(path.join(root, 'missing.jsonl'), a, new Set(), { attempts: 3, delayMs: 5 })).resolves.toBeUndefined();
	});

	it('tells a stopped child from a working one', () => {
		expect(isStopped(parseSteps([planner(a), created('c1'), reply('done')].join('\n')))).toBe(true);
		expect(isStopped(parseSteps([planner(a), created('c1'), planner({ Prompt: 'x' })].join('\n')))).toBe(false);
	});

	it('answers only completed invoke_subagent updates', () => {
		const update = { sessionUpdate: 'tool_call_update', status: 'in_progress', name: 'invoke_subagent', toolCallId: 't', rawInput: {} };
		expect(googleSubagents.childOf('p', update, new Set())).toBeUndefined();
		expect(googleSubagents.childOf('p', { ...update, status: 'completed', name: 'read_file' }, new Set())).toBeUndefined();
	});
});
