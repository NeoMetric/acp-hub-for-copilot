/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ModelWire, RunOptionsWire } from '../../http/wire';

/** The models of an agent the Agent Runs API serves; models of any other source are left out. */
export function runModelsOf(models: readonly ModelWire[], options: RunOptionsWire): ModelWire[] {
	const keys = new Set(options.agents.map(agent => agent.key));
	return models.filter(model => model.acp?.account !== undefined && keys.has(model.acp.account));
}
