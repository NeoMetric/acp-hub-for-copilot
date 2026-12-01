/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { agentToolNameOf, clientToolOf } from '../../../src/engine/agentRuns/clientToolCalls';

describe('clientToolOf', () => {
	it('finds the client tool an agent tool name stands for', () => {
		expect(clientToolOf('mcp__hub__run_in_terminal', 'mcp__{server}__{tool}', ['run_in_terminal'])).toBe('run_in_terminal');
		expect(clientToolOf('mcp_hub_read_file', 'mcp_{server}_{tool}', ['read_file'])).toBe('read_file');
	});

	it('is undefined for a tool of the agent\'s own, or when no name is known', () => {
		expect(clientToolOf('Bash', 'mcp__{server}__{tool}', ['run_in_terminal'])).toBeUndefined();
		expect(clientToolOf(undefined, 'mcp__{server}__{tool}', ['run_in_terminal'])).toBeUndefined();
	});

	it('uses the plain name when the agent has no template', () => {
		expect(clientToolOf('run_in_terminal', undefined, ['run_in_terminal'])).toBe('run_in_terminal');
	});
});

describe('agentToolNameOf', () => {
	it('prefers the adapter\'s answer, then the name, then the title', () => {
		const adapter = { toolNameOf: (update: Readonly<Record<string, unknown>>) => typeof update.own === 'string' ? update.own : undefined };

		expect(agentToolNameOf(adapter, { own: 'A', name: 'B', title: 'C' })).toBe('A');
		expect(agentToolNameOf(adapter, { name: 'B', title: 'C' })).toBe('B');
		expect(agentToolNameOf(adapter, { title: 'C' })).toBe('C');
		expect(agentToolNameOf({}, { title: 'C' })).toBe('C');
		expect(agentToolNameOf({}, {})).toBeUndefined();
	});
});
