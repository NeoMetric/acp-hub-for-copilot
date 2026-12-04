import type { AgentAdapter, AgentSettings, LaunchContext, SessionParamsInput } from '../../core/adapter';
import type { ScannedApp } from './codexApps';
import type { ScannedTools } from './toolScan';

/**
 * The hooks of one agent. `tools` is the account's switched-off fragment, read on every call;
 * a profile places it where its agent takes it, and one with no place for it ignores it.
 */
export interface NativeHooks extends Pick<AgentAdapter, 'launch'> {
	clientCapabilities?: AgentAdapter['clientCapabilities'];
	toolNameOf?: AgentAdapter['toolNameOf'];
	toolUpdate?(update: Record<string, unknown>): Record<string, unknown>;
	mergeConfig?(settings: AgentSettings, env: Record<string, string>, tools?: Record<string, unknown>): Record<string, string>;
	sessionParams?(options: SessionParamsInput, tools?: Record<string, unknown>): Record<string, unknown>;
	/**
	 * Puts a session's plugin folders where an agent that cannot take them with the session finds them;
	 * returns whether that changed anything, which a running agent takes only once it starts again.
	 */
	installPlugins?(ctx: LaunchContext, folders: readonly string[]): boolean;
	/** Lists the account's apps with no model call; only an agent that has apps takes it. */
	scanApps?(ctx: LaunchContext, timeoutMs: number, signal?: AbortSignal): Promise<ScannedApp[]>;
	/** Lists the tools the agent reports of itself with no model call; `accountEnv` is the account's sign-in environment. */
	scanTools?(ctx: LaunchContext, accountEnv: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<ScannedTools>;
	/** Finds the agent's own subagents, for an agent that names them nowhere on ACP. */
	subagents?: NativeSubagents;
}

export interface FoundSubagent {
	sessionId: string;
	name?: string;
	task?: string;
}

export interface NativeSubagents {
	/** For an update completing a call that started one of the agent's own subagents, that subagent; undefined (not a promise) for any other update. */
	childOf(parentSessionId: string, update: Readonly<Record<string, unknown>>, claimed: ReadonlySet<string>): Promise<FoundSubagent | undefined> | undefined;
	/** Whether the subagent has stopped and waits for a message. */
	stopped(childSessionId: string): Promise<boolean>;
}
