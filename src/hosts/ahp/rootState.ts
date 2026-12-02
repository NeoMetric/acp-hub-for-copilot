/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunService } from '../../engine/agentRuns/RunService';
import type { AgentInfo, RootState } from './protocol';

export const HUB_PROVIDER = 'hub';

/** The one hub agent; every saved model is in it, named after the agent it runs on. */
export function rootAgentsOf(runs: RunService): AgentInfo[] {
	return [{
		provider: HUB_PROVIDER,
		displayName: 'ACP Hub',
		description: '',
		models: runs.models().map(model => ({ id: model.id, name: `${model.id.split('/')[0]}/${model.name}`, provider: HUB_PROVIDER })),
	}];
}

export function initialRootState(runs: RunService): RootState {
	return { agents: rootAgentsOf(runs), activeSessions: 0 };
}
