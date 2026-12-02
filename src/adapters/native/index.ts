import type { AgentAdapter, LaunchContext, LaunchSpec } from '../../core/adapter';
import { accountEnvironment, typeIdOf } from '../../core/accounts';
import { claudeNativeHooks } from './claude';
import { codexNativeHooks } from './codex';

const HOOKS: Record<string, Pick<AgentAdapter, 'launch' | 'mergeConfig' | 'sessionParams'>> = {
	claude: claudeNativeHooks,
	codex: codexNativeHooks,
};

/**
 * A copy of the adapter that runs the agent with its own defaults, or `undefined` for an agent with no such profile.
 * An account of the agent keeps its own folder and sign-in.
 */
export function nativeAdapterOf(adapter: AgentAdapter): AgentAdapter | undefined {
	const hooks = HOOKS[typeIdOf(adapter)];
	if (!hooks) {
		return undefined;
	}
	const launch = (ctx: LaunchContext): LaunchSpec => {
		const spec = hooks.launch(ctx);
		const unsetEnv = [...(spec.unsetEnv ?? []), ...(adapter.accounts?.inheritedCredentials ?? []).filter(name => !(name in spec.env))];
		return { ...spec, env: { ...spec.env, ...accountEnvironment(adapter, ctx.storageDir) }, unsetEnv };
	};
	// The descriptors are copied, not the values, so a name that follows its account record stays live.
	return Object.defineProperties({}, {
		...Object.getOwnPropertyDescriptors(adapter),
		launch: { value: launch, enumerable: true },
		mergeConfig: { value: hooks.mergeConfig, enumerable: true },
		sessionParams: { value: hooks.sessionParams, enumerable: true },
		defaultSessionMode: { value: undefined, enumerable: true },
		disableBuiltInTools: { value: () => false, enumerable: true },
	}) as AgentAdapter;
}
