import type { AgentAdapter, AgentSettings, LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { accountEnvironment, typeIdOf } from '../../core/accounts';
import { claudeNativeHooks } from './claude';
import { codexNativeHooks } from './codex';
import type { ScannedApp } from './codexApps';
import { googleNativeHooks } from './google';
import type { NativeHooks, NativeSubagents } from './hooks';

const HOOKS: Record<string, NativeHooks> = {
	claude: claudeNativeHooks,
	codex: codexNativeHooks,
	google: googleNativeHooks,
};

export type { ScannedApp } from './codexApps';
export type { ScannedTools } from './toolScan';

export function nativeToolUpdateOf(adapter: AgentAdapter, update: Record<string, unknown>): Record<string, unknown> {
	return HOOKS[typeIdOf(adapter)]?.toolUpdate?.(update) ?? update;
}

/** How to find the agent's own subagents; undefined for an agent that names them over ACP, or has none. */
export function nativeSubagentsOf(adapter: AgentAdapter): NativeSubagents | undefined {
	return HOOKS[typeIdOf(adapter)]?.subagents;
}

/** How an agent that takes no plugins with a session gets them; undefined for an agent that takes them with the session. */
export function pluginInstallerOf(adapter: AgentAdapter): NativeHooks['installPlugins'] {
	return HOOKS[typeIdOf(adapter)]?.installPlugins;
}

/** How to list the apps of an account of this agent with no model call; undefined for an agent that has none. */
export function scanAppsOf(typeId: string): ((ctx: LaunchContext, timeoutMs: number, signal?: AbortSignal) => Promise<ScannedApp[]>) | undefined {
	return HOOKS[typeId]?.scanApps;
}

/** How to list the tools an agent of this type reports of itself with no model call; undefined for an agent that cannot. */
export function scanToolsOf(typeId: string): NativeHooks['scanTools'] {
	return HOOKS[typeId]?.scanTools;
}

/**
 * A copy of the adapter that runs the agent with its own defaults. An agent with no profile keeps its own hooks.
 * An account of the agent keeps its own folder and sign-in. `toolConfig` is read on every call, so a restart
 * or a new session sees the latest switched-off fragment.
 */
export function nativeAdapterOf(adapter: AgentAdapter, toolConfig: () => Record<string, unknown> = () => ({})): AgentAdapter {
	const profile = HOOKS[typeIdOf(adapter)];
	const hooks = profile ?? adapter;
	const launch = (ctx: LaunchContext): LaunchSpec => {
		const spec = hooks.launch(ctx);
		const unsetEnv = [...(spec.unsetEnv ?? []), ...(adapter.accounts?.inheritedCredentials ?? []).filter(name => !(name in spec.env))];
		return { ...spec, env: { ...spec.env, ...accountEnvironment(adapter, ctx.storageDir) }, unsetEnv };
	};
	// The descriptors are copied, not the values, so a name that follows its account record stays live.
	return Object.defineProperties({}, {
		...Object.getOwnPropertyDescriptors(adapter),
		clientCapabilities: { value: { ...adapter.clientCapabilities, ...profile?.clientCapabilities }, enumerable: true },
		toolNameOf: { value: profile?.toolNameOf ?? adapter.toolNameOf, enumerable: true },
		// Client tools always reach the agent directly; the catalog is a chat-completions choice.
		toolPresentation: { value: undefined, enumerable: true },
		launch: { value: launch, enumerable: true },
		// An agent with no profile is called exactly as before; only a profile takes the fragment.
		mergeConfig: { value: profile?.mergeConfig ? (settings: AgentSettings, env: Record<string, string>) => profile.mergeConfig!(settings, env, toolConfig()) : hooks.mergeConfig, enumerable: true },
		sessionParams: { value: profile?.sessionParams ? (options: SessionParamsInput) => profile.sessionParams!(options, toolConfig()) : hooks.sessionParams, enumerable: true },
		defaultSessionMode: { value: undefined, enumerable: true },
		disableBuiltInTools: { value: () => false, enumerable: true },
	}) as AgentAdapter;
}
