/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentClient, AgentClientDeps, AgentSession, PromptResult } from '../acp/agentClient';
import type { AcpTokenUsage } from '../acp/protocol';
import type { Part, PromptSection, ToolDef, ToolResult } from '../model/chat';
import type { StreamEvent } from '../model/stream';
import type { ChatIdentity } from './cache';
import type { AnchorRecord, AnchorState } from './anchors';
import type { AgentMessage } from './checkpoints';
import type { Checkpoint, SavedSession } from './sessionStore';
import type { AgentAdapter, LastModelCall } from '../../core/adapter';

/** The part of {@link AgentClient} the service uses; tests hand in a fake. */
export type AgentApi = Pick<AgentClient,
	'ensureStarted' | 'createSession' | 'resumeSession' | 'forkSession' | 'deleteSession' | 'supportsFork' | 'supportsDelete' | 'closeSession' | 'setConfigOption' | 'setSessionModel'
	| 'prompt' | 'cancel' | 'restart' | 'stopWhenIdle' | 'hasBackgroundTasks' | 'isRunning' | 'requiresSignIn' | 'onDidChange'
	| 'updateContext' | 'signInWithMethod' | 'dispose'>;

/** An open endpoint of the tool bridge, which one chat session holds. */
export interface BridgeEndpoint {
	readonly url: string;
	readonly token: string;
}

/**
 * The tool bridge as the engine sees it: the host's MCP loopback that exposes
 * the request's tools to the agent, and hands a call back to the engine.
 */
export interface ToolBridge {
	registerSession(tools: readonly ToolDef[], execute: (name: string, input: unknown, signal: AbortSignal) => Promise<ToolResult | undefined>, options?: { readonly maxResultChars?: number; readonly toolPresentation?: 'catalog' }): Promise<BridgeEndpoint>;
	updateTools(token: string, tools: readonly ToolDef[]): void;
	unregisterSession(token: string): void;
	/** Closes every stream and its heartbeat and stops the loopback server, for a host that is going away. */
	drain?(): void;
}

/** One tool call handed to the host, settled when its result comes back. */
export interface PendingToolCall {
	readonly resolve: (content: readonly Part[], isError: boolean) => void;
	readonly reject: (error: Error) => void;
}

/** A tool call that arrived between two responses, waiting for the next one. */
export interface HeldToolCall extends PendingToolCall {
	readonly callId: string;
	readonly name: string;
	readonly input: object;
}

/**
 * One ACP turn. A turn can outlive a single request: when the agent calls a
 * tool, the response ends so the host runs the tool, and the next request
 * carrying the tool result continues the same turn.
 */
export interface ActiveTurn {
	sink: (event: StreamEvent) => void;
	prompt: Promise<PromptResult>;
	readonly sessionId: string;
	result?: PromptResult;
	error?: unknown;
	finished: boolean;
	/** False once the current response returned; late output has nowhere to go. */
	streaming: boolean;
	readonly pending: Map<string, PendingToolCall>;
	/** Calls the agent made while no response was open; the next response carries them. */
	readonly held: HeldToolCall[];
	/** Cancellations of every request that carried the turn, undone with it. */
	readonly cancellations: Array<() => void>;
	/** Fails the tool calls no response picked up in time. */
	toolDeadline?: NodeJS.Timeout;
	waiters: Array<() => void>;
	toolCalls: number;
	characters: number;
	/** Characters of thinking text the agent streamed this turn. */
	thoughtCharacters?: number;
	/** Token counts of the last model call, as reported by the agent. */
	contextUsed?: number;
	contextSize?: number;
	/** The last model call the agent made, for an agent whose protocol reports only the turn's sums. */
	lastCall?: LastModelCall;
	/** Token counts of the model calls this turn has made so far, added up (agents that report each call). */
	requestUsage?: AcpTokenUsage;
	/** Model calls seen through `usage_update` and the tokens they sent, added up (agents that report only the turn's cache split). */
	contextCalls: number;
	contextSent: number;
	/** What the agent said this turn, message by message, for the checkpoint the turn leaves. */
	readonly agentMessages: AgentMessage[];
	/** How many anchors the session held when the turn started; a failed turn marks the ones after partial. */
	anchorsFrom?: number;
	/** The tail the session had taken before the turn's user message; a failed turn goes back to it, so a retry sends that message again. */
	tailBeforeUser?: string[];
	/** Completion tokens already reported to the host. */
	reportedTokens: number;
	startedAt: number;
}

/** The workspace a chat belongs to, which can differ from the one the window has open. */
export interface ChatContext {
	/** The folders the host rendered into the chat, when it rendered any. */
	readonly folders: readonly string[] | undefined;
	/** Where the agent is rooted. */
	readonly cwd: string;
	/** The sections of the system prompt the client sent with the request. */
	readonly prompt: readonly PromptSection[] | undefined;
}

/** How the guidance of a chat differs from the one its saved session was given. */
export interface GuidanceChange {
	/** Lines the saved session never saw. */
	readonly added: readonly string[];
	/** How many lines it saw that are gone. */
	readonly removed: number;
	/** The labelled sections the agent had until now that are gone; they are named, not repeated. */
	readonly retired?: ReadonlyArray<{ readonly id: string; readonly label: string }>;
	/** The ids of the sections the saved session did not have. */
	readonly addedSections?: readonly string[];
	/** The text of the lines that are gone, apart from those of retired sections; known only when the earlier guidance is. */
	readonly goneLines?: readonly string[];
}

/** A stored conversation that a request can continue instead of starting over. */
export interface Reuse {
	readonly kind: 'resume' | 'fork';
	readonly saved: SavedSession;
	/** Where a fork is taken; a fork without one copies the saved session up to its latest message. */
	readonly checkpoint?: Checkpoint;
	/** Set when the chat resumes its own session although the guidance differs; the change is sent with the next prompt. */
	readonly guidanceChange?: GuidanceChange;
	/** The anchors the stored conversation holds, up to the fork point for a fork. */
	readonly anchors: readonly AnchorRecord[];
	/** What it took after its last whole anchor (see {@link AnchorState}). */
	readonly tail: readonly string[];
}

export interface ChatSession extends AnchorState {
	/** The agent process the session lives in; a chat rooted in another workspace has another one. */
	readonly agent: AgentApi;
	/** The client the chat belongs to; the sessions kept at once are counted per owner. */
	readonly owner: string;
	readonly acp: AgentSession;
	readonly endpoint: BridgeEndpoint;
	/** The guidance in it is what the agent has been told, so it follows the guidance changes sent to the session. */
	context: ChatContext;
	/** The ends of the turns the session holds, which a later request can fork from. */
	checkpoints: Checkpoint[];
	/** How often each agent message text occurs in the session, to number the occurrences in a fork point. */
	readonly messageCounts: Map<string, number>;
	/** Whether the extension made the session by forking, which lets it delete the session when its entry expires. */
	forked?: boolean;
	model: string;
	/** How many tools the host offered with the latest request; none marks a request the host made for itself. */
	toolCount: number;
	/** The tool names the session's bridge serves now, with the hash saved for them. */
	openedTools: ReadonlySet<string>;
	/** Whether the session was given the workspace prompt; a request that offers no tools gets none. */
	readonly hasPrompt: boolean;
	/** Whether the hub's usage tool may be offered: fixed when the session opens, outside the client's tool set. */
	readonly usageAllowed: boolean;
	/** Whether the session's bridge serves the hub's usage tool now; false while a client tool of that name wins. */
	usageTool: boolean;
	/** Hashes of what the session opened with, saved so a later window can tell whether it may pick the session up again. */
	toolsHash: string;
	readonly toolPresentation?: 'catalog';
	guidanceHash: string;
	readonly promptHash: string;
	/** Hash of the user and mode instructions the agent was last given, so each change is sent once. */
	instructionsHash?: string;
	/** Guidance the session has not been told about yet, because it was resumed or the host changed it since; the next prompt carries it. */
	guidanceChange?: GuidanceChange;
	/** Set when the session continues a stored conversation. Its first model call logs whether the cache served it. */
	reused?: { readonly how: 'resumed' | 'forked'; readonly from: string; logged: boolean };
	/** How the chat is listed by whoever shows per-chat figures. */
	chat?: ChatIdentity;
	/** Failed turns in a row, so a session that keeps failing is replaced instead of kept forever. */
	failures: number;
	/** When the chat last asked for something or finished a turn; a session idle for long enough is released. */
	lastActive: number;
	/** The `model|effort` pair the agent already refused, so the warning is said once. */
	effortFailure?: string;
	/** The context the agent last reported; some agents report it only after they started the tools of a call, so the first response of a turn would otherwise report none. */
	contextUsed?: number;
	turn?: ActiveTurn;
}

/** A finished chat turn. */
export interface FinishedTurn {
	readonly usage: AcpTokenUsage | undefined;
	/** Whether the host made the request for its own purposes, such as a chat title, which it does without offering tools. */
	readonly background: boolean;
	/** The chat the turn belongs to. */
	readonly chat?: ChatIdentity;
	readonly model: string;
	/** What the agent last reported about its context window. */
	readonly contextUsed?: number;
	readonly contextSize?: number;
}

/** Re-exported so the chat modules keep one import site for the agent's own types. */
export type { AgentAdapter, AgentClientDeps, ChatIdentity };
