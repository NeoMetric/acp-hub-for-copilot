/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { PickerNames } from '../../../src/core/clientFolders';
import { approvalOf, modeOf, NEUTRAL_PICKERS, pickerProperties } from '../../../src/hosts/ahp/pickers';

const named: PickerNames = {
	approval: { key: 'autoApprove', manual: 'default', allowAll: 'autoApprove' },
	mode: { key: 'mode', interactive: 'interactive', autopilot: 'autopilot' },
};

describe('pickers', () => {
	it('offers two enums a client may change per session and per chat', () => {
		const properties = pickerProperties(NEUTRAL_PICKERS);
		expect(Object.keys(properties)).toEqual(['approval', 'agentMode']);
		expect(properties.approval).toMatchObject({ enum: ['manual', 'allowAll'], default: 'manual', sessionMutable: true, chatMutable: true });
		expect(properties.agentMode).toMatchObject({ enum: ['interactive', 'autopilot'], default: 'interactive', sessionMutable: true, chatMutable: true });
	});

	it('reads the chat first, then the session', () => {
		expect(approvalOf(NEUTRAL_PICKERS, { approval: 'allowAll' }, { approval: 'manual' })).toBe('allowAll');
		expect(approvalOf(NEUTRAL_PICKERS, {}, { approval: 'allowAll' })).toBe('allowAll');
		expect(modeOf(NEUTRAL_PICKERS, {}, { agentMode: 'autopilot' })).toBe('autopilot');
	});

	it('never allows all on a value it does not know', () => {
		expect(approvalOf(NEUTRAL_PICKERS, { approval: 'yes please' }, undefined)).toBe('manual');
		expect(modeOf(NEUTRAL_PICKERS, undefined, undefined)).toBe('interactive');
	});

	it('reads the keys and values a client named', () => {
		expect(modeOf(named, { mode: 'autopilot' }, undefined)).toBe('autopilot');
		expect(approvalOf(named, { autoApprove: 'autoApprove' }, undefined)).toBe('allowAll');
		expect(approvalOf(named, { approval: 'allowAll' }, undefined)).toBe('manual');
	});
});
