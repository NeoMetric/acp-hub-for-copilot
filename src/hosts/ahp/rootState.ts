/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunService } from '../../engine/agentRuns/RunService';
import type { AgentInfo, RootState } from './protocol';

/** One agent per run target, with the saved models that belong to it. */
export function rootAgentsOf(runs: RunService): AgentInfo[] {
	const models = runs.models();
	return runs.options().agents.map(target => ({
		provider: target.key,
		displayName: target.displayName,
		description: '',
		models: models
			.filter(model => model.agent === target.key)
			.map(model => ({ id: model.id, name: model.name, provider: target.key })),
	}));
}

export function initialRootState(runs: RunService): RootState {
	return { agents: rootAgentsOf(runs), activeSessions: 0 };
}
