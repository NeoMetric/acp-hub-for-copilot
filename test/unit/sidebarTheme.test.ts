/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { SidebarHost, type SidebarPageDeps } from '../../src/sidebar/host';
import type { ControlTransport } from '../../src/ui/transport';

function setup(options: { theme?: () => 'light' | 'dark'; withThemeEvents?: boolean } = {}) {
	const transport: ControlTransport = {
		send: () => { },
		onState: () => () => { },
	};
	const themeListeners = new Set<() => void>();
	let subscriptionsDisposed = 0;
	const deps: SidebarPageDeps = {
		assetUri: path => ({ path }) as never,
		theme: options.theme,
		onThemeChange: options.withThemeEvents === false ? undefined : listener => {
			themeListeners.add(listener);
			return { dispose() { themeListeners.delete(listener); subscriptionsDisposed++; } };
		},
	};
	let disposed: (() => void) | undefined;
	const webview = {
		options: {} as Record<string, unknown>,
		html: '',
		cspSource: 'csp-source',
		asWebviewUri: (uri: { path: string }) => uri.path,
		onDidReceiveMessage: () => ({ dispose() { } }),
		postMessage: async () => true,
	};
	new SidebarHost(transport, deps).resolveWebviewView({
		webview,
		onDidDispose: (callback: () => void) => { disposed = callback; return { dispose() { } }; },
	} as never);
	return {
		webview,
		fireThemeChange: () => { for (const listener of [...themeListeners]) { listener(); } },
		dispose: () => disposed?.(),
		subscriptionsDisposed: () => subscriptionsDisposed,
	};
}

describe('SidebarHost theme', () => {
	it('puts the theme on the html element', () => {
		expect(setup({ theme: () => 'dark' }).webview.html).toContain('<html lang="en" data-theme="dark">');
	});

	it('leaves the attribute off when the host gives no theme', () => {
		const { webview } = setup();
		expect(webview.html).toContain('<html lang="en">');
		expect(webview.html).not.toContain('data-theme');
	});

	it('lets the webview load fonts from its own origin', () => {
		expect(setup().webview.html).toContain('font-src csp-source');
	});

	it('rebuilds the page when the theme changes, and stops after the view is disposed', () => {
		let theme: 'light' | 'dark' = 'dark';
		const view = setup({ theme: () => theme });
		expect(view.webview.html).toContain('data-theme="dark"');

		theme = 'light';
		view.fireThemeChange();
		expect(view.webview.html).toContain('data-theme="light"');

		view.dispose();
		expect(view.subscriptionsDisposed()).toBe(1);
		theme = 'dark';
		view.fireThemeChange();
		expect(view.webview.html).toContain('data-theme="light"');
	});
});
