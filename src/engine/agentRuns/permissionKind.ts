/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** What a permission request is for, from the kind ACP names on the tool call it belongs to. */
export function permissionKindOf(toolCall: Record<string, unknown> | undefined): 'edit' | 'execute' | 'fetch' | 'other' {
	switch (toolCall?.kind) {
		case 'edit':
		case 'delete':
		case 'move':
			return 'edit';
		case 'execute':
			return 'execute';
		case 'fetch':
			return 'fetch';
		default:
			return 'other';
	}
}

/** The files the tool call touches, or else the command it runs; what a person needs to see before they allow it. */
export function permissionDetailOf(toolCall: Record<string, unknown> | undefined): string | undefined {
	const locations = Array.isArray(toolCall?.locations) ? toolCall.locations as unknown[] : [];
	const paths = locations
		.map(location => (location as { path?: unknown } | null)?.path)
		.filter((value): value is string => typeof value === 'string' && value.length > 0);
	if (paths.length > 0) {
		return paths.join(', ');
	}
	const rawInput = toolCall?.rawInput as { command?: unknown } | null | undefined;
	return typeof rawInput?.command === 'string' ? rawInput.command : undefined;
}