import type { LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { googleAdapter, googleLaunchSpec } from '../google';
import { googleSubagents } from './googleSubagents';
import type { NativeHooks } from './hooks';

/** Both settings forced so that no custom agent file is written or named: the CLI runs its own agent. */
function launch(ctx: LaunchContext): LaunchSpec {
	const settings = { ...ctx.settings, useAgentBuiltInTools: true, replaceSystemPrompt: false };
	return googleLaunchSpec({ ...ctx, settings }, process.env, process.platform);
}

function sessionParams(input: SessionParamsInput): Record<string, unknown> {
	if (!input.systemPromptAppend) {
		return {};
	}
	return { _meta: { antigravity: { systemPrompt: { append: input.systemPromptAppend } } } };
}

export const googleNativeHooks: NativeHooks = {
	launch,
	mergeConfig: googleAdapter.mergeConfig,
	sessionParams,
	subagents: googleSubagents,
};
