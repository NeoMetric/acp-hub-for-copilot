import type { AgentAdapter, AgentSettings, SessionParamsInput } from '../../core/adapter';

/**
 * The hooks of one agent. `tools` is the account's switched-off fragment, read on every call;
 * a profile places it where its agent takes it, and one with no place for it ignores it.
 */
export interface NativeHooks extends Pick<AgentAdapter, 'launch'> {
	mergeConfig?(settings: AgentSettings, env: Record<string, string>, tools?: Record<string, unknown>): Record<string, string>;
	sessionParams?(options: SessionParamsInput, tools?: Record<string, unknown>): Record<string, unknown>;
}
