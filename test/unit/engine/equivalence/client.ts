/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { vi } from 'vitest';
import type { AgentAdapter } from '../../../../src/core/adapter';
import { ChatService } from '../../../../src/engine/chat/ChatService';
import type { AgentApi } from '../../../../src/engine/chat/types';
import type { ChatMessage, ChatRequest, Part, PromptSection, ToolDef } from '../../../../src/engine/model/chat';
import type { StreamEvent } from '../../../../src/engine/model/stream';
import type { HostPort } from '../../../../src/engine/ports/host';
import { tidyRequest } from '../../../../src/hosts/vscode/messageTidy';
import { FakeAgent, FakeBridge } from './fakeAgent';

/** How the simulated client wraps what the user says. */
export type Mode = 'vscode' | 'cli';

/** What one request made the engine do. */
export interface Recorded {
	readonly op: string;
	readonly prompts: string[][];
	readonly results: string[];
}

/**
 * Turns a request into what the client sends the server. The VS Code extension tidies
 * the user's messages and sends the instructions apart (`tidyRequest`, as `bodyOf` does);
 * the CLI has nothing in between, so its request goes as it is.
 */
export function outgoing(request: ChatRequest, mode: Mode): ChatRequest {
	if (mode === 'cli') {
		return request;
	}
	const words = request.messages.map(message => message.role === 'user' && !message.parts.some(part => part.type === 'tool-result')
		? { text: message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'), textOnly: message.parts.every(part => part.type === 'text') }
		: undefined);
	const tidied = tidyRequest(words);
	const messages = request.messages.map((message, index): ChatMessage => {
		const text = tidied.texts[index];
		if (text === undefined) {
			return message;
		}
		const images = message.parts.filter(part => part.type === 'image');
		const parts: Part[] = [...(text.length > 0 ? [{ type: 'text' as const, text }] : []), ...images];
		return { role: 'user', parts: parts.length > 0 ? parts : [{ type: 'text', text: '' }] };
	});
	return {
		...request,
		messages,
		...(tidied.instructions === undefined ? {} : { instructions: tidied.instructions }),
		...(tidied.transientTail === 0 ? {} : { transientTail: tidied.transientTail }),
	};
}

const SYSTEM: ChatMessage = { role: 'system', parts: [{ type: 'text', text: 'You are a coding assistant. Work in /work.' }] };

function memento() {
	const values = new Map<string, unknown>();
	return {
		values,
		keys: () => [...values.keys()],
		get: <T>(key: string, fallback?: T) => (values.has(key) ? structuredClone(values.get(key)) as T : fallback),
		update: (key: string, value: unknown) => { values.set(key, structuredClone(value)); return Promise.resolve(); },
	};
}

/** The engine, the agent and the stored state one scenario runs against; `reload` is a new window over the same state. */
export class World {
	readonly bridge = new FakeBridge();
	readonly agent = new FakeAgent(this.bridge);
	readonly state = memento();
	readonly log: Recorded[] = [];
	/** Every line the engine logged, in order. */
	readonly lines: string[] = [];
	/** The saved sessions as they stood at each reload, for the version 2 scenarios of later builds. */
	readonly snapshots: unknown[] = [];
	service: ChatService;
	private externalForks = 0;

	/**
	 * seeds replaces the saved sessions at each reload with the ones today's build saved then,
	 * so the version 2 scenarios start from entries of version 2.
	 */
	constructor(readonly adapter: AgentAdapter, private readonly storageDir: string, private readonly seeds: readonly unknown[] = []) {
		this.service = this.create();
	}

	get storeKey(): string {
		return `acpHub.savedSessions.${this.adapter.id}`;
	}

	async reload(): Promise<void> {
		await this.service.close();
		const saved = (this.state.get<Array<Record<string, unknown>>>(this.storeKey) ?? []).map(entry => ({ ...entry, savedAt: 0 }));
		const seed = this.seeds[this.snapshots.length] as Array<Record<string, unknown>> | undefined;
		this.snapshots.push(saved);
		if (seed) {
			await this.state.update(this.storeKey, seed.map(entry => ({ ...entry, savedAt: Date.now() })));
		}
		this.service = this.create();
	}

	async close(): Promise<void> {
		await this.service.close();
	}

	private create(): ChatService {
		const host: HostPort = {
			log: message => { this.lines.push(message); },
			state: this.state,
			secrets: { get: () => Promise.resolve(undefined), set: () => Promise.resolve(), delete: () => Promise.resolve() },
			settings: { get: () => undefined },
			storageRoot: '',
			chatIdentity: request => ({ id: request.chatId, cwd: request.cwd || '/work', workspaceFolders: [] }),
			promptOf: request => request.systemPrompt ?? sectionsOfSystem(request.messages),
			stripHostSections: text => text,
			chatWideContextOf: () => undefined,
			executeTool: () => Promise.resolve({ content: [] }),
			ui: { requestSignIn: () => undefined, notify: () => Promise.resolve(undefined), openExternal: () => Promise.resolve() },
		};
		const adapter: AgentAdapter = this.adapter.forker
			? {
				...this.adapter,
				forker: {
					locate: vi.fn(async () => 'fork-program'),
					fork: vi.fn(async () => ({ sessionId: `x${++this.externalForks}` })),
					missing: { message: 'missing', helpLabel: 'Install', helpUrl: 'https://example.com', declineLabel: 'Use transcript' },
				},
			}
			: this.adapter;
		return new ChatService({
			adapter,
			host,
			bridge: this.bridge,
			resolveLaunch: async () => ({ entryPath: 'test', installDir: '', storageDir: this.storageDir, workspaceFolder: '/work', settings: {} }),
			createClient: () => this.agent as unknown as AgentApi,
		});
	}
}

function sectionsOfSystem(messages: readonly ChatMessage[]): PromptSection[] | undefined {
	const system = messages.find(message => message.role === 'system');
	const text = system?.parts.map(part => part.type === 'text' ? part.text : '').join('');
	return text ? [{ id: 'guidance', text }] : undefined;
}

/** What the user said, rendered afresh for every request as the client does. */
interface UserEntry {
	readonly kind: 'user';
	readonly text: string;
	clock: number;
	readonly mode?: string;
}

type Entry = UserEntry | { readonly kind: 'raw'; readonly message: ChatMessage };

const tool = (name: string): ToolDef => ({ name, description: name, inputSchema: {} });

/** A chat as a client keeps it: it builds each request from what the engine streamed back. */
export class Client {
	history: Entry[] = [];
	/** The calls the last response handed over, which the next request answers. */
	pending: Array<{ callId: string; name: string }> = [];
	tools = ['read', 'write'];
	instructions = 'Prefer small functions.';
	modeInstructions = '';
	/** Ends every request with a reminder-only message that the next request leaves out. */
	deferred = false;
	/** Gives every earlier message of the CLI the selection of the moment. */
	rewrapSelection = false;
	/** Whether the client puts the user's instructions in a user message; VS Code does. */
	sendsInstructions: boolean;
	private clock = 0;
	private generation = 0;
	private calls = 0;

	constructor(readonly world: World, readonly mode: Mode, public chatId = 'chat-1') {
		this.sendsInstructions = mode === 'vscode';
	}

	/** A copy of this chat under another id, cut before the `beforeUser`-th thing the user said. */
	forkTo(chatId: string, beforeUser?: number): Client {
		const copy = new Client(this.world, this.mode, chatId);
		copy.history = beforeUser === undefined ? [...this.history] : this.history.slice(0, this.userIndex(beforeUser));
		copy.tools = [...this.tools];
		copy.instructions = this.instructions;
		copy.sendsInstructions = this.sendsInstructions;
		copy.clock = this.clock;
		return copy;
	}

	snapshot(): Entry[] {
		return [...this.history];
	}

	restore(history: Entry[]): void {
		this.history = [...history];
		this.pending = [];
	}

	async send(text: string, how: { stop?: boolean; keepPartial?: boolean } = {}): Promise<void> {
		this.history.push({ kind: 'user', text, clock: ++this.clock, ...(this.modeInstructions ? { mode: this.modeInstructions } : {}) });
		await this.respond(how);
	}

	/** Answers the calls the last response handed over, with whatever else the client adds next to them. */
	async results(extra: Entry[] = [], content = 'ok'): Promise<void> {
		for (const call of this.pending) {
			this.history.push(raw('user', { type: 'tool-result', callId: call.callId, content: [{ type: 'text', text: `${call.name}: ${content}` }] }));
		}
		this.history.push(...extra);
		await this.respond();
	}

	/** Sends the chat again as it stands, as a client does after dropping a call it cancelled. */
	resend(): Promise<void> {
		return this.respond();
	}

	/** Drops the last response and sends the last message again, which the client renders afresh. */
	async retry(how: { stop?: boolean; keepPartial?: boolean } = {}): Promise<void> {
		const index = this.history.map(entry => entry.kind).lastIndexOf('user');
		this.history = this.history.slice(0, index + 1);
		(this.history[index] as UserEntry).clock = ++this.clock;
		await this.respond(how);
	}

	async editLast(text: string): Promise<void> {
		const index = this.history.map(entry => entry.kind).lastIndexOf('user');
		this.history = this.history.slice(0, index);
		await this.send(text);
	}

	/** Rewrites the `n`-th thing the user said; everything after it is gone. */
	async editAt(n: number, text: string): Promise<void> {
		this.history = this.history.slice(0, this.userIndex(n));
		await this.send(text);
	}

	/** Replaces the conversation with one summary message. */
	compact(): void {
		this.history = [{ kind: 'user', text: 'Summary: the user asked questions and got answers.', clock: ++this.clock }];
		this.pending = [];
	}

	/** Another model answered a message in this chat. */
	otherModel(question: string, answer: string): void {
		this.history.push({ kind: 'user', text: question, clock: ++this.clock }, raw('assistant', { type: 'text', text: answer }));
	}

	userEntry(text: string): Entry {
		return { kind: 'user', text, clock: ++this.clock };
	}

	/** A notice the client adds on its own, and the call it makes to follow it up. */
	notice(): Entry[] {
		const callId = `toolu_${++this.calls}`;
		return [
			raw('user', { type: 'text', text: '<system_notification>\nAgent "background" finished.\n</system_notification>' }),
			raw('assistant', { type: 'tool-call', callId, name: 'read_agent', input: { id: 'background' } }),
			raw('user', { type: 'tool-result', callId, content: [{ type: 'text', text: 'background output' }] }),
		];
	}

	skillContext(): Entry {
		return raw('user', { type: 'text', text: '<skill-context name="tdd">\nWrite the test first.\n</skill-context>' });
	}

	/** Replaces the result the client sends for a call it stopped waiting for. */
	cancelledResults(): Entry[] {
		const entries = this.pending.map(call => raw('user', { type: 'tool-result', callId: call.callId, content: [{ type: 'text', text: 'The user cancelled the tool call.' }] }));
		this.pending = [];
		return entries;
	}

	/** Drops the response that made the last calls, as a client does when the user cancels them. */
	dropLastCalls(): void {
		const index = this.history.map(entry => entry.kind === 'raw' && entry.message.role === 'assistant').lastIndexOf(true);
		this.history = this.history.slice(0, index);
		this.pending = [];
	}

	private userIndex(n: number): number {
		let seen = 0;
		const index = this.history.findIndex(entry => entry.kind === 'user' && ++seen === n);
		if (index < 0) {
			throw new Error(`the chat has no user message ${n}`);
		}
		return index;
	}

	private render(): ChatMessage[] {
		this.generation++;
		const messages: ChatMessage[] = [SYSTEM];
		if (this.sendsInstructions) {
			messages.push(text('user', `When generating code, please follow these user provided coding instructions.\n<instructions>\n${this.instructions}\n</instructions>`));
		}
		const users = this.history.filter(entry => entry.kind === 'user');
		const newest = users.at(-1);
		for (const entry of this.history) {
			messages.push(entry.kind === 'raw' ? entry.message : text('user', this.wrap(entry, entry === newest)));
		}
		if (this.deferred) {
			messages.push(text('user', `<system_reminder>\nDeferred tools: search, fetch (${this.generation}).\n</system_reminder>`));
		}
		return messages;
	}

	private wrap(entry: UserEntry, newest: boolean): string {
		if (this.mode === 'cli') {
			const selection = this.rewrapSelection ? this.generation : entry.clock;
			return `<ide_selection>line ${selection}</ide_selection>\n${entry.text}`;
		}
		const reminder = newest ? '' : `<system_reminder>\nTools in force (${this.generation}).\n</system_reminder>\n`;
		// The mode's instructions stay with the request they were sent with.
		const mode = entry.mode ? `<modeInstructions>\n${entry.mode}\n</modeInstructions>` : '';
		return `${reminder}${mode}<context>\nThe current date and time is 2026-11-30T10:00:${String(entry.clock).padStart(2, '0')}.\n</context>\n<reminderInstructions>\nBe concise.\n</reminderInstructions>\n<userRequest>\n${entry.text}\n</userRequest>`;
	}

	private async respond(how: { stop?: boolean; keepPartial?: boolean } = {}): Promise<void> {
		const { agent } = this.world;
		const before = { created: agent.created.length, resumed: agent.resumed.length, forks: agent.forks.length, prompts: agent.prompts.length, results: agent.results.length };
		const request: ChatRequest = { chatId: this.chatId, cwd: '', messages: this.render(), tools: this.tools.map(tool), model: 'test-model' };
		const events: StreamEvent[] = [];
		const controller = new AbortController();
		agent.onStop = how.stop ? () => controller.abort() : undefined;
		let error: string | undefined;
		try {
			await this.world.service.respond(outgoing(request, this.mode), event => events.push(event), controller.signal);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}
		agent.onStop = undefined;

		const said = events.flatMap(event => event.type === 'text' ? [event.text] : []).join('');
		const calls = events.flatMap(event => event.type === 'tool-call' ? [{ callId: event.callId, name: event.name, input: event.input }] : []);
		if (calls.length > 0) {
			const parts: Part[] = [...(said ? [{ type: 'text' as const, text: said }] : []), ...calls.map(call => ({ type: 'tool-call' as const, ...call }))];
			this.history.push({ kind: 'raw', message: { role: 'assistant', parts } });
			this.pending = calls.map(call => ({ callId: call.callId, name: call.name }));
		} else {
			this.pending = [];
			const stopped = how.stop === true || error !== undefined;
			if (said && (!stopped || how.keepPartial)) {
				this.history.push(raw('assistant', { type: 'text', text: said }));
			}
		}

		const ops = [
			...agent.created.slice(before.created).map(id => `new:${id}`),
			...agent.forks.slice(before.forks).map(fork => `fork:${fork.source}@${fork.point?.messageId ?? '-'}#${fork.point?.messageOccurrence ?? '-'}`),
			...agent.resumed.slice(before.resumed).map(id => `resume:${id}`),
			...(agent.prompts.length > before.prompts ? ['prompt'] : []),
			...(agent.results.length > before.results ? ['result'] : []),
			...(error === undefined ? [] : [`error:${normalize(error)}`]),
		];
		this.world.log.push({
			op: ops.join(' '),
			prompts: agent.prompts.slice(before.prompts).map(prompt => [prompt.sessionId, ...prompt.texts.map(normalize)]),
			results: agent.results.slice(before.results).map(normalize),
		});
	}
}

function raw(role: ChatMessage['role'], part: Part): Entry {
	return { kind: 'raw', message: { role, parts: [part] } };
}

function text(role: ChatMessage['role'], value: string): ChatMessage {
	return { role, parts: [{ type: 'text', text: value }] };
}

/** Hub call ids carry a nonce of the process; the golden holds them without it. */
function normalize(value: string): string {
	return value.replace(/acp-hub-[0-9a-f]{8}-/g, 'hub-');
}
