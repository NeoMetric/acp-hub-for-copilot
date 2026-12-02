import type { AgentAdapter, AgentSettings, LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { accountEnvironment, typeIdOf } from '../../core/accounts';
import { claudeNativeHooks } from './claude';
import { codexNativeHooks } from './codex';
import { googleNativeHooks } from './google';
import type { NativeHooks } from './hooks';

const HOOKS: Record<string, NativeHooks> = {
	claude: claudeNativeHooks,
	codex: codexNativeHooks,
	google: googleNativeHooks,
};

/**
 * A copy of the adapter that runs the agent with its own defaults. An agent with no profile keeps its own hooks.
 * An account of the agent keeps its own folder and sign-in. `toolConfig` is read on every call, so a restart
 * or a new session sees the latest switched-off fragment.
 */
export function nativeAdapterOf(adapter: AgentAdapter, toolConfig: () => Record<string, unknown> = () => ({})): AgentAdapter {
	const hooks = HOOKS[typeIdOf(adapter)] ?? adapter;
	const launch = (ctx: LaunchContext): LaunchSpec => {
		const spec = hooks.launch(ctx);
		const unsetEnv = [...(spec.unsetEnv ?? []), ...(adapter.accounts?.inheritedCredentials ?? []).filter(name => !(name in spec.env))];
		return { ...spec, env: { ...spec.env, ...accountEnvironment(adapter, ctx.storageDir) }, unsetEnv };
	};
	// The descriptors are copied, not the values, so a name that follows its account record stays live.
	return Object.defineProperties({}, {
		...Object.getOwnPropertyDescriptors(adapter),
		launch: { value: launch, enumerable: true },
		mergeConfig: { value: hooks.mergeConfig && ((settings: AgentSettings, env: Record<string, string>) => hooks.mergeConfig!(settings, env, toolConfig())), enumerable: true },
		sessionParams: { value: hooks.sessionParams && ((options: SessionParamsInput) => hooks.sessionParams!(options, toolConfig())), enumerable: true },
		defaultSessionMode: { value: undefined, enumerable: true },
		disableBuiltInTools: { value: () => false, enumerable: true },
	}) as AgentAdapter;
}
