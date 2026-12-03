import * as fs from 'node:fs';
import type { LaunchContext, LaunchSpec, SessionParamsInput } from '../../core/adapter';
import { googleAdapter, googleLaunchSpec } from '../google';
import { installGoogleSkills, pluginSkillsFolderOf } from './googleSkills';
import { googleSubagents } from './googleSubagents';
import type { NativeHooks } from './hooks';

/**
 * Both settings forced so that no custom agent file is written or named: the CLI runs its own agent. The
 * account's plugin skills folder joins the workspace, so the agent loads the client's skills with its own.
 */
function launch(ctx: LaunchContext): LaunchSpec {
	const settings = { ...ctx.settings, useAgentBuiltInTools: true, replaceSystemPrompt: false };
	const spec = googleLaunchSpec({ ...ctx, settings }, process.env, process.platform);
	if (spec.shell) {
		// Arguments that go through `cmd.exe` are checked by the spec; a path is not passed that way.
		return spec;
	}
	const folder = pluginSkillsFolderOf(ctx.storageDir);
	fs.mkdirSync(folder, { recursive: true });
	return { ...spec, args: [...spec.args, `--add-dir=${folder}`] };
}

function installPlugins(ctx: LaunchContext, folders: readonly string[]): boolean {
	return installGoogleSkills(pluginSkillsFolderOf(ctx.storageDir), folders);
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
	installPlugins,
	subagents: googleSubagents,
};
