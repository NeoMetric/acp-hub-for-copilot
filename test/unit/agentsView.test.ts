/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { AgentCardState, ProviderCardState } from '../../src/ui/messages';
import { renderCards, renderProviders } from '../../src/ui/render';

function card(overrides: Partial<AgentCardState> = {}): AgentCardState {
	return {
		id: 'one',
		displayName: 'Agent One',
		vendor: 'one',
		install: 'installed',
		removable: true,
		signedIn: 'yes',
		enabled: true,
		visible: true,
		added: true,
		settings: [],
		usage: { status: 'unsupported', windows: [] },
		...overrides,
	};
}

function provider(overrides: Partial<ProviderCardState> = {}): ProviderCardState {
	return {
		id: 'p1',
		type: 'openrouter',
		typeName: 'OpenRouter',
		label: '',
		prefix: 'openrouter',
		aliases: [],
		displayName: 'OpenRouter',
		enabled: true,
		hasKey: true,
		keyStatus: 'ok',
		baseUrl: 'https://openrouter.ai/api/v1',
		defaultBaseUrl: 'https://openrouter.ai/api/v1',
		headers: {},
		modelCount: 3,
		usage: { status: 'unsupported', windows: [] },
		...overrides,
	} as ProviderCardState;
}

describe('the Agents view', () => {
	it('opens with a page head that counts the agents ready and the ones that need a sign-in', () => {
		const html = renderCards([card({ id: 'a' }), card({ id: 'b' }), card({ id: 'c', signedIn: 'no' })]);
		expect(html.startsWith('<div class="page-head">')).toBe(true);
		expect(html).toContain('<h1>ACP agents</h1>');
		expect(html).toContain('<p class="subtitle">2 ready · 1 needs sign-in</p>');
	});

	it('leaves the sign-in count out when nothing needs one', () => {
		expect(renderCards([card()])).toContain('<p class="subtitle">1 ready</p>');
	});

	it('draws a usage window as a meter with its percent and reset caption', () => {
		const html = renderCards([card({ usage: { status: 'ok', windows: [{ label: '5h', usedPercent: 42, resets: 'in 2h' }] } })]);
		expect(html).toMatch(/<div class="meter">[^]*<span class="num">42%<\/span>[^]*<div class="bar"><i style="width:42%"><\/i><\/div>[^]*<p class="caption">resets in 2h<\/p>/);
		expect(html).not.toContain('bar signal');
	});

	it('uses the signal bar only above 80 percent', () => {
		const usage = (usedPercent: number): AgentCardState['usage'] => ({ status: 'ok', windows: [{ label: '5h', usedPercent }] });
		expect(renderCards([card({ usage: usage(81) })])).toContain('<div class="bar signal"><i style="width:81%">');
		expect(renderCards([card({ usage: usage(80) })])).not.toContain('bar signal');
	});

	it('never paints a cache hit rate with the signal bar, however high', () => {
		const usage: AgentCardState['usage'] = { status: 'ok', windows: [{ label: 'Cumulative cache hit rate', usedPercent: 95 }] };
		const html = renderCards([card({ usage })]);
		expect(html).toContain('<div class="bar"><i style="width:95%">');
		expect(html).not.toContain('bar signal');
		expect(renderCards([card({ usage: { status: 'ok', windows: [{ label: '5h', usedPercent: 85 }] } })])).toContain('bar signal');
	});

	it('toggles an agent with a switch that keeps its action and agent hooks', () => {
		const html = renderCards([card()]);
		expect(html).toMatch(/<input class="switch sm" type="checkbox" aria-label="Use Default" data-action="setEnabled" data-agent="one" checked>/);
	});

	it('draws the card menu and refresh buttons as inline svg, never as glyphs', () => {
		const html = renderCards([card()]);
		const buttons = [
			/<summary[^>]*aria-label="More actions for Agent One"[^>]*>[^]*?<\/summary>/.exec(html)?.[0],
			/<button[^>]*data-action="refreshUsage"[^>]*>[^]*?<\/button>/.exec(renderCards([card({ usage: { status: 'ok', windows: [] } })]))?.[0],
		];
		for (const button of buttons) {
			expect(button).toContain('<svg');
			expect(button).not.toMatch(/[⚙⋯]/);
		}
	});

	it('styles an error with the error class and escapes it', () => {
		const html = renderCards([card({ error: '<b>boom</b>' })]);
		expect(html).toContain('<div class="error">&lt;b&gt;boom&lt;/b&gt;</div>');
	});

	it('gives the signal style to the Sign in button of a signed-out agent only', () => {
		expect(renderCards([card({ signedIn: 'no' })])).toContain('<button class="btn signal" data-action="signIn" data-agent="one">Sign in</button>');
		expect(renderCards([card({ signedIn: 'unknown' })])).not.toContain('btn signal');
		expect(renderCards([card({ signedIn: 'yes' })])).not.toContain('btn signal');
	});

	it('keeps the sign-in URL, the code entry and their hooks', () => {
		const html = renderCards([card({ signedIn: 'no', signInUrl: { url: 'https://x.test/a?b=1', message: 'Open it', codeEntry: true } })]);
		expect(html).toContain('data-action="copySignInUrl"');
		expect(html).toContain('data-action="openSignInUrl"');
		expect(html).toContain('data-code-input="true"');
		expect(html).toContain('data-action="submitSignInCode"');
		expect(html).toContain('https://x.test/a?b=1');
	});

	it('offers adding an agent from a menu', () => {
		const html = renderCards([card(), card({ id: 'two', displayName: 'Two', visible: false })]);
		expect(html).toContain('data-action="addAgent" data-agent="two"');
	});
});

describe('agent cards', () => {
	const settings: AgentCardState['settings'] = [{ key: 'toolSearch', label: 'Tool search', description: '', type: 'enum', value: 'on', options: ['on', 'off'] }];
	const headOf = (html: string): string => /<div class="panel-head">[^]*?<\/div>(?=<)/.exec(html.slice(html.indexOf('<section class="panel" data-agent="one"')))?.[0] ?? '';

	it('has no Settings button, no settings drawer and no settings for all agents', () => {
		const html = renderCards([card({ settings })]);
		expect(html).not.toContain('data-action="toggleSettings"');
		expect(html).not.toContain('class="drawer"');
		expect(html).not.toContain('Settings for all ACP agents');
		expect(html).not.toContain('data-key="toolSearch"');
	});

	it('offers Uninstall in the card menu of a removable installed agent', () => {
		const head = headOf(renderCards([card()]));
		expect(head).toContain('<details class="menu-anchor">');
		expect(head).toContain('<button role="menuitem" data-action="uninstall" data-agent="one">Uninstall agent</button>');
		expect(headOf(renderCards([card({ busy: 'Working' })]))).toContain('<button role="menuitem" data-action="uninstall" data-agent="one" disabled>Uninstall agent</button>');
	});

	it('has no card menu when there is nothing to uninstall', () => {
		expect(headOf(renderCards([card({ removable: false })]))).not.toContain('menu-anchor');
		expect(headOf(renderCards([card({ install: 'not-installed' })]))).not.toContain('menu-anchor');
	});

	it('notes the memory use of many accounts on the card', () => {
		const extras = (count: number): AgentCardState[] => Array.from({ length: count }, (_, index) => card({ id: `one-${index}`, accountOf: 'one', accountName: `A${index}` }));
		const note = 'Each account runs its own processes, so many accounts use more memory.';
		expect(renderCards([card(), ...extras(11)])).toContain(note);
		expect(renderCards([card(), ...extras(10)])).not.toContain(note);
	});
});

describe('the providers section', () => {
	const ui = { keyEntry: new Set<string>(), confirmRemove: new Set<string>() };

	it('shows the key status text and never a key value', () => {
		const html = renderProviders([provider()], [], ui);
		expect(html).toContain('Key accepted');
		expect(html).not.toMatch(/sk-/);
		expect(html).not.toContain('value="sk');
		expect(renderProviders([provider({ hasKey: false })], [], ui)).toContain('API key needed');
	});

	it('keeps provider settings in the API Key providers section', () => {
		const html = renderProviders([provider()], [], { ...ui, openSettings: new Set(['openrouter']) });
		expect(html.startsWith('<div class="provider-section">')).toBe(true);
		expect(html).toContain('data-provider-card="p1"');
		expect(html).toContain('data-action="setProviderTypeEnabled" data-provider-type="openrouter"');
		expect(html).toContain('data-action="saveProviderBaseUrl"');
		expect(html).toContain('data-action="removeProvider"');
	});
});
