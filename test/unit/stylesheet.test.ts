/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.resolve(__dirname, '..', '..', 'media', 'sidebar.css'), 'utf8');

describe('media/sidebar.css', () => {
	it('names no VS Code variable or class', () => {
		expect(css).not.toMatch(/--vscode-|\.vscode-/);
	});

	it('loads both Geist fonts from the relative fonts folder', () => {
		expect(css).toMatch(/@font-face[^}]*url\("fonts\/Geist-Variable\.woff2"\)/);
		expect(css).toMatch(/@font-face[^}]*url\("fonts\/GeistMono-Variable\.woff2"\)/);
	});

	it('chooses the theme by attribute or by the system preference', () => {
		expect(css).toContain('[data-theme="dark"]');
		expect(css).toContain('@media (prefers-color-scheme: dark)');
		expect(css).toContain('container-type: inline-size');
	});

	it.each([
		'#f6f6f4', '#0f0f11', '#ffffff', '#18181b', '#e4e4e7', '#27272a', '#f4f4f5', '#71717a', '#a1a1aa',
		'#ececec', '#ff5a1f', '#ff6a33', '#c2410c', '#fff4ee', '#16a34a', '#22c55e',
	])('defines the token %s', (hex) => {
		expect(css.toLowerCase()).toContain(hex);
	});

	it('keeps the chart series class names', () => {
		for (const name of ['series-input', 'series-cache-read', 'series-cache-write', 'series-output']) {
			expect(css).toContain(name);
		}
	});

	it('resets the default body padding and keeps code in the page colour', () => {
		expect(css).toMatch(/html,\s*body\s*\{[^}]*margin:\s*0;[^}]*padding:\s*0/);
		expect(css).toMatch(/code,\s*kbd,\s*pre,\s*samp\s*\{[^}]*color:\s*inherit/);
	});

	it('lets the top bar status shrink under the narrow breakpoint', () => {
		const narrow = css.slice(css.indexOf('@container (max-width: 640px)'));
		expect(narrow).toMatch(/\.status\s*\{[^}]*min-width:\s*0/);
		expect(narrow).toMatch(/\.status \.mono\s*\{[^}]*text-overflow:\s*ellipsis/);
		expect(css).toMatch(/\.attention > span\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/);
	});
});
