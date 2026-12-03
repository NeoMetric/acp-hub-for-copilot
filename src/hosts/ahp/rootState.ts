/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunService } from '../../engine/agentRuns/RunService';
import type { ContextWindows } from './contextWindows';
import type { AgentInfo, RootState } from './protocol';

export const HUB_PROVIDER = 'hub';

/** The one hub agent; every saved model is in it, named after the agent it runs on. */
export function rootAgentsOf(runs: RunService, windows?: ContextWindows): AgentInfo[] {
	return [{
		provider: HUB_PROVIDER,
		displayName: 'ACP Hub',
		description: '',
		capabilities: { multipleChats: {} },
		models: runs.models().map(model => {
			const contextWindow = windows?.of(model.id);
			return {
				id: model.id, name: `${model.id.split('/')[0]}/${model.name}`, provider: HUB_PROVIDER,
				...(model.maxInputTokens === undefined ? {} : { maxPromptTokens: model.maxInputTokens }),
				...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
				...(contextWindow === undefined ? {} : { maxContextWindow: contextWindow }),
				...(model.imageInput === undefined ? {} : { supportsVision: model.imageInput }),
				...(model.efforts?.length ? { configSchema: { type: 'object' as const, properties: {
					thinkingLevel: {
						type: 'string' as const, title: 'Reasoning Effort',
						enum: model.efforts.map(effort => effort.value),
						enumLabels: model.efforts.map(effort => effort.label),
						enumDescriptions: model.efforts.map(effort => effort.description),
						...(model.defaultEffort === undefined ? {} : { default: model.defaultEffort }),
					},
				} } } : {}),
			};
		}),
	}];
}

export function initialRootState(runs: RunService, windows?: ContextWindows): RootState {
	return { agents: rootAgentsOf(runs, windows), activeSessions: 0 };
}
