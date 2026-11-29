/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type IconName = 'more' | 'copy' | 'refresh' | 'settings' | 'external' | 'plus' | 'close' | 'check' | 'chevron' | 'info' | 'power';

const SHAPES: Record<IconName, string> = {
	more: '<circle cx="3.5" cy="8" r=".75"/><circle cx="8" cy="8" r=".75"/><circle cx="12.5" cy="8" r=".75"/>',
	copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/>',
	refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.55"/><path d="M13 2.5v3h-3"/>',
	settings: '<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>',
	external: '<path d="M9 2.5h4.5V7M13.5 2.5l-6 6M11.5 9v3.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1H7"/>',
	plus: '<path d="M8 3v10M3 8h10"/>',
	close: '<path d="M4 4l8 8M12 4l-8 8"/>',
	check: '<path d="M3 8.5l3.2 3.2L13 5"/>',
	chevron: '<path d="M4 6l4 4 4-4"/>',
	info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.25v3.5M8 5v.01"/>',
	power: '<path d="M8 2.5v5"/><path d="M4.8 4.5a4.5 4.5 0 1 0 6.4 0"/>',
};

/** An inline 16 px SVG that takes its colour from the text around it. */
export function icon(name: IconName): string {
	return `<svg class="i" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${SHAPES[name]}</svg>`;
}
