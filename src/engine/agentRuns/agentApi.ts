/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { TOOL_SERVER_NAME } from '../../core/toolServer';
import type { AgentClient } from '../acp/agentClient';
import type { AcpMcpHttpServer } from '../acp/protocol';
import type { PromptSection, ToolDef, ToolResult } from '../model/chat';

/** The part of {@link AgentClient} the agent runs use; tests hand in a fake. */
export type AgentApi = Pick<AgentClient,
	'ensureStarted' | 'createSession' | 'resumeSession' | 'forkSession' | 'deleteSession' | 'supportsFork' | 'supportsDelete' | 'closeSession' | 'setConfigOption' | 'setSessionModel'
	| 'prompt' | 'cancel' | 'restart' | 'stopWhenIdle' | 'hasBackgroundTasks' | 'isRunning' | 'requiresSignIn' | 'onDidChange'
	| 'updateContext' | 'signInWithMethod' | 'dispose'> & {
	/** Reports every title the agent gives one of its sessions, also one that comes after the turn has ended. */
	onTitle?(listener: (sessionId: string, title: string) => void): () => void;
};

/** An open endpoint of the tool bridge, which one session holds. */
export interface BridgeEndpoint {
	readonly url: string;
	readonly token: string;
}

/** The host's MCP loopback that exposes a run's tools to the agent and hands a call back. */
export interface ToolBridge {
	registerSession(tools: readonly ToolDef[], execute: (name: string, input: unknown, signal: AbortSignal) => Promise<ToolResult | undefined>, options?: { readonly maxResultChars?: number; readonly toolPresentation?: 'catalog' }): Promise<BridgeEndpoint>;
	updateTools(token: string, tools: readonly ToolDef[]): void;
	unregisterSession(token: string): void;
	/** Closes every stream and its heartbeat and stops the loopback server, for a host that is going away. */
	drain?(): void;
}

/** The ACP server entry that points a session at the host's tool bridge. */
export function bridgeServer(endpoint: BridgeEndpoint): AcpMcpHttpServer {
	return {
		type: 'http' as const,
		name: TOOL_SERVER_NAME,
		url: endpoint.url,
		headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }],
	};
}

function join(sections: readonly PromptSection[]): string | undefined {
	return sections.length === 0 ? undefined : sections.map(section => section.text).join('\n\n');
}

/** What the session prompt is made of: every section the host did not mark as belonging to one chat. */
export function openingPromptOf(sections: readonly PromptSection[] | undefined): string | undefined {
	return join((sections ?? []).filter(section => section.kind !== 'chat'));
}
