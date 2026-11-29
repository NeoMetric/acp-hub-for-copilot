/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STORE_MIGRATIONS } from '../../../migrations/store';
import type { StoreMigrationContext } from '../../../migrations/store/context';
import { runMigrations, type MigrationReport } from '../../core/migrations';
import { textOf } from '../../engine/chat/messages';
import type { ChatMessage, ChatRequest } from '../../engine/model/chat';
import { DEFAULT_CHAT_OWNER, type ChatIdentity, type HostPort, type Log } from '../../engine/ports/host';
import type { ConfigReader, StateStore } from '../../engine/ports/state';
import { createFileStore } from '../../engine/store/fileStore';
import { defaultWorkspaceOf, loadConfig } from './config';
import type { AcpRequestExtras } from './wire';

/** The header a client names its chat with; a client that sends none gets a name from its opening. */
export const CHAT_ID_HEADER = 'x-chat-id';

/** The header a client names the folder its chat works in with. */
export const CWD_HEADER = 'x-acp-cwd';

/** Writes one message to the server's stderr, which is where a headless host tells what it does. */
export const stderrLog: Log = (message, level = 'info') => {
	process.stderr.write(`${new Date().toISOString()} ${level.toUpperCase()} ${message}\n`);
};

/** What a request's headers said, which its neutral request cannot hold. */
export interface RequestHeaders {
	readonly chatId?: string;
	readonly cwd?: string;
}

/** What a request's wire said about the chat: the `acp` extras, and the older headers. */
export interface RequestExtras {
	readonly acp?: AcpRequestExtras;
	readonly headers?: RequestHeaders;
}

/**
 * The extras of each request, beside it as the VS Code host keeps what the
 * workbench sent: the engine hands the host a neutral request and the server is
 * the only part that saw the wire.
 *
 * The extras are kept for each message as well as for the request, because the
 * engine asks for the chat's context with a slice of the messages it was given:
 * a slice is a new array, but it holds the same messages.
 */
const EXTRAS = new WeakMap<ChatRequest, RequestExtras>();
const MESSAGE_EXTRAS = new WeakMap<ChatMessage, RequestExtras>();

/** Records what the wire said about `request`, so the host can name its chat. */
export function rememberExtras(request: ChatRequest, extras: RequestExtras): void {
	EXTRAS.set(request, extras);
	for (const message of request.messages) {
		MESSAGE_EXTRAS.set(message, extras);
	}
}

function extrasOf(request: ChatRequest): RequestExtras | undefined {
	return EXTRAS.get(request);
}

/** The extras of a request, found from any of the messages it carried. */
function extrasOfMessages(messages: readonly ChatMessage[]): RequestExtras | undefined {
	for (const message of messages) {
		const extras = MESSAGE_EXTRAS.get(message);
		if (extras) {
			return extras;
		}
	}
	return undefined;
}

export interface HeadlessHostOptions {
	/** The store the host keeps and the agents are installed in. */
	readonly root: string;
	/** Where the host tells what it does; stderr by default. */
	readonly log?: Log;
	/** The client whose chats these are: the token's principal, or `default` when there is none. */
	readonly owner?: string;
}

/** The headless host, which also writes the settings the control page changes. */
export interface HeadlessHost extends HostPort {
	/** Writes one `acpHub.<key>` value into `config.json`. */
	writeSetting(key: string, value: unknown): Promise<void>;
}

/**
 * Runs the store migrations over a config and a state. The server and the
 * extension both call this once the store is opened and before anything reads it.
 */
export function runStoreMigrations(options: {
	readonly root: string;
	readonly config: StoreMigrationContext['config'];
	readonly state: StateStore;
	readonly log: Log;
}): Promise<MigrationReport> {
	const { root, config, state, log } = options;
	return runMigrations({
		scope: 'store',
		migrations: STORE_MIGRATIONS,
		context: { config, state, log },
		state,
		lockDir: root,
		log,
	});
}

/** Opens the store at `root` and runs its migrations; the server awaits this before it builds anything that reads accounts. */
export function migrateStore(options: { readonly root: string; readonly log: Log }): Promise<MigrationReport> {
	return runStoreMigrations({ ...openStoreFiles(options), log: options.log });
}

/** Opens the config and the state of the store at `root`, making the folder when it is not there yet. */
export function openStoreFiles(options: { readonly root: string; readonly log: Log }): {
	readonly root: string;
	readonly config: StoreMigrationContext['config'];
	readonly state: StateStore;
} {
	const root = path.resolve(options.root);
	fs.mkdirSync(root, { recursive: true });
	return { root, config: loadConfig(root, options.log), state: createFileStore(root).state };
}

/** The engine's host, for a process with no window and no workbench. */
export function createHeadlessHost(options: HeadlessHostOptions): HeadlessHost {
	const root = path.resolve(options.root);
	const log = options.log ?? stderrLog;
	fs.mkdirSync(root, { recursive: true });

	const settings = loadConfig(root, log);
	const { state, secrets } = createFileStore(root);

	return {
		log,
		state,
		secrets,
		settings,
		storageRoot: root,
		writeSetting: (key, value) => settings.set(key, value),
		chatIdentity: request => identityOf(request, settings, options.owner ?? DEFAULT_CHAT_OWNER),
		// The client wrote the sections itself, so they are used as they stand.
		promptOf: request => request.systemPrompt,
		// The host writes no sections of its own into the text the engine forwards.
		stripHostSections: text => text,
		chatWideContextOf: messages => extrasOfMessages(messages)?.acp?.chatContext,
		// The engine never asks this: it hands a tool call to the response that is
		// open, and this host keeps that call in `ToolCallParking` until the client
		// re-posts its result. A call with no response to carry it is refused by
		// the bridge, so nothing can reach a host-side tool runner.
		executeTool: () => {
			throw new Error('executeTool is not used by this host: the HTTP client runs tool calls and re-posts their results.');
		},
		ui: {
			requestSignIn: agentId => log(`${agentId} needs credentials; sign in through the control page.`, 'warn'),
			notify: async message => {
				log(message);
				return undefined;
			},
			openExternal: async url => {
				log(`Open ${url}`);
			},
		},
	};
}

/**
 * The chat a request belongs to. A client that names its chat keeps the name;
 * every other chat is named by the folder it works in and its opening words, so
 * a stock OpenAI client that re-posts the same conversation finds it again. The
 * `acp` extras name it first, then the headers, then what the request itself says.
 */
function identityOf(request: ChatRequest, settings: ConfigReader, owner: string): ChatIdentity {
	const extras = extrasOf(request);
	const cwd = folderOf(request, extras, settings);
	const opening = openingOf(request.messages);
	return {
		id: namedChatId(request, extras) ?? fingerprintOf(cwd, opening),
		cwd,
		workspaceFolders: extras?.acp?.workspaceFolders ?? [],
		label: trimmed(extras?.acp?.label) ?? labelOf(opening),
		owner,
	};
}

/**
 * The owner a bearer token names: a short, stable label that does not reveal the
 * token, so two servers sharing one store count their quotas apart. A server
 * without a token has one anonymous principal.
 */
export function ownerOfToken(token: string | undefined): string {
	return token === undefined
		? DEFAULT_CHAT_OWNER
		: `bearer:${createHash('sha256').update(token).digest('hex').slice(0, 8)}`;
}

/**
 * The name the chat is listed under. `acp.chatId` names it for its figures and is
 * shared by the sub-agents of one chat; the request's own name is the session key
 * the server derived for the engine, so it names the chat only when the client sent
 * no session key of its own. A chat named nowhere is named by its folder and opening.
 */
function namedChatId(request: ChatRequest, extras: RequestExtras | undefined): string | undefined {
	const own = trimmed(request.chatId);
	const session = trimmed(extras?.acp?.sessionKey);
	return trimmed(extras?.acp?.chatId) ?? trimmed(extras?.headers?.chatId) ?? (session !== undefined && session === own ? undefined : own);
}

function folderOf(request: ChatRequest, extras: RequestExtras | undefined, settings: ConfigReader): string {
	return trimmed(extras?.acp?.cwd) ?? trimmed(extras?.headers?.cwd) ?? trimmed(request.cwd) ?? defaultWorkspaceOf(settings) ?? process.cwd();
}

/** The first thing the user said, which names the chat and seeds its fingerprint. */
function openingOf(messages: readonly ChatMessage[]): string {
	const first = messages.find(message => message.role === 'user');
	return first ? textOf(first).trim() : '';
}

function labelOf(opening: string): string | undefined {
	if (opening === '') {
		return undefined;
	}
	return opening.length > 40 ? `${opening.slice(0, 39)}…` : opening;
}

function fingerprintOf(cwd: string, opening: string): string {
	return createHash('sha1').update(`${cwd}\n${opening}`).digest('hex').slice(0, 12);
}

function trimmed(value: string | undefined): string | undefined {
	const text = value?.trim();
	return text ? text : undefined;
}

/** A tool call a chat's client is running, as the response that carried it named it. */
export interface ParkedToolCall {
	readonly callId: string;
	readonly name: string;
}

/**
 * The tool calls the clients of each chat are running.
 *
 * The engine hands a call to the response that is open and holds it until a
 * later request brings the result back. This host cannot run the tool itself,
 * so it remembers each call to answer two questions: may this chat settle that
 * call, and has the client waited too long? A call is filed under its chat as
 * well as its id, so two chats cannot settle each other's calls, and one the
 * client never answers is failed instead of staying parked in the engine.
 *
 * The wait is the agent's own, as the engine applies it in the sidebar: a tool
 * that waits for a person, like a question to the user, may take minutes, and
 * cutting it off would end the turn under the client's feet. Only a wait the
 * server was given explicitly replaces it.
 */
export class ToolCallParking {

	/** The calls of each chat, by call id, with the timer that will fail them when their wait is bounded. */
	private readonly chats = new Map<string, Map<string, NodeJS.Timeout | undefined>>();

	/** @param override A wait for every call, whatever the agent's policy says; absent, each call gets its own. */
	constructor(private readonly override: number | undefined, private readonly log: Log) { }

	/** Keeps `call` until the client returns its result; `fail` runs if it does not in `waitMs`. */
	park(chatId: string, call: ParkedToolCall, fail: () => void, waitMs: number): void {
		this.forget(chatId, call.callId);
		const calls = this.chats.get(chatId) ?? new Map<string, NodeJS.Timeout | undefined>();
		this.chats.set(chatId, calls);
		const wait = this.override ?? waitMs;
		if (!Number.isFinite(wait)) {
			// The agent itself waits for as long as its own turn allows, so the call is
			// held until a request settles it or the chat goes away.
			calls.set(call.callId, undefined);
			return;
		}
		const timer = setTimeout(() => {
			this.forget(chatId, call.callId);
			this.log(`Chat ${chatId} did not answer tool ${call.name} (${call.callId}) within ${Math.round(wait / 1000)}s; failing the call.`, 'warn');
			fail();
		}, wait);
		timer.unref();
		calls.set(call.callId, timer);
	}

	/** Whether the chat still holds the call, so a result for it may be taken. */
	has(chatId: string, callId: string): boolean {
		return this.chats.get(chatId)?.has(callId) === true;
	}

	/** Whether another chat holds the call, so this one may not settle it. */
	heldElsewhere(chatId: string, callId: string): boolean {
		for (const [owner, calls] of this.chats) {
			if (owner !== chatId && calls.has(callId)) {
				return true;
			}
		}
		return false;
	}

	/** Takes the call a request answers, so its timer cannot fail a call already settled. */
	take(chatId: string, callId: string): boolean {
		return this.forget(chatId, callId);
	}

	/** Forgets every call of one chat, e.g. when its client disconnects and no result can come. */
	clear(chatId: string): void {
		const calls = this.chats.get(chatId);
		if (!calls) {
			return;
		}
		for (const timer of calls.values()) {
			clearTimeout(timer);
		}
		this.chats.delete(chatId);
	}

	/** Forgets every call, e.g. when the server stops and no client can answer any more. */
	dispose(): void {
		for (const calls of this.chats.values()) {
			for (const timer of calls.values()) {
				clearTimeout(timer);
			}
		}
		this.chats.clear();
	}

	private forget(chatId: string, callId: string): boolean {
		const calls = this.chats.get(chatId);
		if (!calls?.has(callId)) {
			return false;
		}
		clearTimeout(calls.get(callId));
		calls.delete(callId);
		if (calls.size === 0) {
			this.chats.delete(chatId);
		}
		return true;
	}
}
