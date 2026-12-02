/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** How much of the earlier conversation a chat hands to the agent it switches to. */
export interface HandoffOptions {
	/** `compact` names the tools that ran; `full` includes all text, arguments and results without clipping. */
	readonly detail: 'compact' | 'full';
	readonly maxCharacters: number;
	readonly maxToolResultCharacters: number;
}

export const DEFAULT_HANDOFF_OPTIONS: HandoffOptions = {
	detail: 'full',
	maxCharacters: 40_000,
	maxToolResultCharacters: 4_000,
};

/** The restored-chat settings (`resume.*`), which apply to every agent; `get` reads one by its key. */
export function readHandoffOptions(get: (key: string) => unknown): HandoffOptions {
	const positive = (key: string, fallback: number): number => {
		const value = get(key);
		return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
	};
	return {
		detail: get('resume.transcriptDetail') === 'compact' ? 'compact' : DEFAULT_HANDOFF_OPTIONS.detail,
		maxCharacters: positive('resume.transcriptMaxCharacters', DEFAULT_HANDOFF_OPTIONS.maxCharacters),
		maxToolResultCharacters: positive('resume.transcriptMaxToolResultCharacters', DEFAULT_HANDOFF_OPTIONS.maxToolResultCharacters),
	};
}
