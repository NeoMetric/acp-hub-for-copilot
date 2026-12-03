import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FoundSubagent, NativeSubagents } from '../../../src/adapters/native/hooks';
import { NativeSubagentLoader } from '../../../src/engine/agentRuns/nativeSubagentLoader';

interface Notification {
	sessionId: string;
	update: Record<string, unknown>;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

const completion = { sessionUpdate: 'tool_call_update', toolCallId: 'inv-1', name: 'invoke_subagent', status: 'completed', rawInput: { Role: 'Pinger', Prompt: 'Say PONG' } };
const modelOption = { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-hydrogen', options: [] };
const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } };
const pinger: FoundSubagent = { sessionId: 'kid', name: 'Pinger', task: 'Say PONG' };

function harness(childOf: NativeSubagents['childOf'], stopped: () => Promise<boolean> = async () => false) {
	const delivered: Notification[] = [];
	const logs: string[] = [];
	const adopted: string[][] = [];
	const loads: Array<ReturnType<typeof deferred<readonly unknown[]>>> = [];
	const loader = new NativeSubagentLoader({
		subagents: { childOf, stopped },
		load: () => {
			const load = deferred<readonly unknown[]>();
			loads.push(load);
			return load.promise;
		},
		adopt: (child, parent, callId) => { adopted.push([child, parent, callId]); },
		deliver: notification => { delivered.push(notification); },
		log: message => { logs.push(message); },
	});
	const completions = () => delivered.filter(n => n.update === completion);
	return { loader, delivered, logs, adopted, loads, completions };
}

/** A harness whose child is found and loaded. */
async function loaded(stopped: () => Promise<boolean>) {
	const h = harness(() => Promise.resolve(pinger), stopped);
	h.loader.accept('p', completion);
	await vi.advanceTimersByTimeAsync(0);
	h.loads[0].resolve([modelOption]);
	await vi.advanceTimersByTimeAsync(0);
	return h;
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('NativeSubagentLoader', () => {
	it('passes on updates that start no subagent', () => {
		const { loader } = harness(() => undefined);
		expect(loader.accept('p', chunk)).toBe(true);
	});

	it('makes the card, loads the child and routes its work before the call completes', async () => {
		const { loader, delivered, adopted, loads, completions } = harness(() => Promise.resolve(pinger));
		expect(loader.accept('p', completion)).toBe(false);
		await vi.advanceTimersByTimeAsync(0);
		expect(loader.accept('kid', chunk)).toBe(false);
		loads[0].resolve([modelOption]);
		await vi.advanceTimersByTimeAsync(0);

		expect(adopted).toEqual([['kid', 'p', 'inv-1']]);
		expect(delivered).toEqual([
			{ sessionId: 'p', update: { sessionUpdate: 'tool_call_update', toolCallId: 'inv-1', subagent: { name: 'Pinger', task: 'Say PONG' } } },
			{ sessionId: 'kid', update: { sessionUpdate: 'config_option_update', configOptions: [modelOption] } },
			{ sessionId: 'kid', update: chunk },
		]);
		expect(completions()).toEqual([]);
	});

	it('completes the call once the child stops', async () => {
		const stopped = vi.fn(async () => false);
		const { completions } = await loaded(stopped);
		await vi.advanceTimersByTimeAsync(1500);
		expect(completions()).toEqual([]);

		stopped.mockImplementation(async () => true);
		await vi.advanceTimersByTimeAsync(1500);
		expect(completions()).toEqual([{ sessionId: 'p', update: completion }]);
		await vi.advanceTimersByTimeAsync(3000);
		expect(completions()).toHaveLength(1);
	});

	it('keeps the call open while the child works quietly in a long tool call', async () => {
		const stopped = vi.fn(async () => false);
		const { completions } = await loaded(stopped);
		await vi.advanceTimersByTimeAsync(5 * 1500);
		expect(stopped).toHaveBeenCalledTimes(5);
		expect(completions()).toEqual([]);
	});

	it('hands back held completions when the prompt ends, and ignores what resolves later', async () => {
		const lookup = deferred<FoundSubagent | undefined>();
		const { loader, delivered, adopted } = harness(() => lookup.promise);
		expect(loader.accept('p', completion)).toBe(false);
		expect(loader.settle('p')).toEqual([completion]);
		lookup.resolve(pinger);
		await vi.advanceTimersByTimeAsync(0);
		expect(delivered).toEqual([]);
		expect(adopted).toEqual([]);
	});

	it('releases the call when the child cannot be loaded', async () => {
		const { loader, logs, loads, completions } = harness(() => Promise.resolve(pinger));
		loader.accept('p', completion);
		await vi.advanceTimersByTimeAsync(0);
		loads[0].reject(new Error('no such session'));
		await vi.advanceTimersByTimeAsync(0);
		expect(completions()).toEqual([{ sessionId: 'p', update: completion }]);
		expect(logs).toHaveLength(1);
	});

	it('gives two calls looked up at once their own children', async () => {
		const ids = ['c1', 'c2'];
		const { loader, adopted } = harness((_parent, _update, claimed) => {
			const id = ids.find(candidate => !claimed.has(candidate));
			return Promise.resolve(id === undefined ? undefined : { sessionId: id });
		});
		loader.accept('p', completion);
		loader.accept('p', { ...completion, toolCallId: 'inv-2' });
		await vi.advanceTimersByTimeAsync(0);
		expect(adopted).toEqual([['c1', 'p', 'inv-1'], ['c2', 'p', 'inv-2']]);
	});

	it('leaves the call as it is when no child is found', async () => {
		const { loader, delivered } = harness(() => Promise.resolve(undefined));
		loader.accept('p', completion);
		await vi.advanceTimersByTimeAsync(0);
		expect(delivered).toEqual([{ sessionId: 'p', update: completion }]);
	});
});
