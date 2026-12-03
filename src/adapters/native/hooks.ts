import type { AgentAdapter, AgentSettings, LaunchContext, SessionParamsInput } from '../../core/adapter';
import type { ScannedApp } from './codexApps';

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
	/** Lists the account's apps with no model call; only an agent that has apps takes it. */
	scanApps?(ctx: LaunchContext, timeoutMs: number, signal?: AbortSignal): Promise<ScannedApp[]>;
}
