/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { expect, it } from 'vitest';
import { clientToolsOf } from '../../../src/hosts/ahp/clientTools';
import { enabledGroupsFor } from '../../../src/core/presets';

it('does not mark client tools as live terminals, so the agent keeps its own shell', () => {
	const tools = clientToolsOf([{ name: 'open_browser', description: 'Opens a page', inputSchema: { type: 'object' } }] as never);
	expect(tools[0].liveExecute).toBeUndefined();
	const adapter = { toolGroups: [{ id: 'shell', label: 'Shell', category: 'execute' as const }] };
	expect(enabledGroupsFor('agent-tools', adapter, tools)).toEqual(['shell']);
});
