/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import type { AgentCardState, ControlAction, ControlState, ProviderCardState, ServerView } from '../../src/ui/messages';
import { mountPage } from '../../src/ui/page';
import type { ControlTransport } from '../../src/ui/transport';

const SERVER: ServerView = { port: 8791, savedPort: 8791, url: 'http://127.0.0.1:8791/?token=abc', portFromEnv: false, alive: true };

function agent(id: string, over: Partial<AgentCardState> = {}): AgentCardState {
	return {
		id,
		displayName: `Agent ${id}`,
		install: 'installed',
		removable: true,
		signedIn: 'yes',
		enabled: true,
		visible: true,
		added: true,
		settings: [],
		usage: { status: 'idle', windows: [] },
		vendor: id,
		...over,
	};
}

function provider(id: string, over: Partial<ProviderCardState> = {}): ProviderCardState {
	return {
		id,
		type: 'openai',
		typeName: 'OpenAI',
		label: id,
		prefix: `openai-${id}`,
		aliases: [],
		displayName: `OpenAI · ${id}`,
		vendor: `OpenAI · ${id}`,
		enabled: true,
		baseUrl: '',
		defaultBaseUrl: '',
		headers: {},
		hasKey: true,
		keyStatus: 'ok',
		modelCount: 0,
		usage: { status: 'idle', windows: [] },
		...over,
	};
}

class FakeRoot {
	innerHTML = '';
	private readonly listeners = new Map<string, (event: unknown) => void>();

	addEventListener(type: string, listener: (event: unknown) => void): void {
		this.listeners.set(type, listener);
	}

	fire(type: string, target: unknown): void {
		this.listeners.get(type)?.({ target });
	}

	/** Elements the page may find, by the exact selector it asks with; the others are not in the page. */
	readonly found = new Map<string, unknown>();
	readonly asked: string[] = [];

	querySelector(selector: string): unknown {
		this.asked.push(selector);
		return this.found.get(selector) ?? null;
	}
}

function mount(state: ControlState) {
	const sent: ControlAction[] = [];
	let deliver: (state: ControlState) => void = () => undefined;
	const transport = {
		send: (action: ControlAction) => { sent.push(action); },
		onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; },
	} as ControlTransport;
	const root = new FakeRoot();
	mountPage(transport, root as unknown as HTMLElement);
	deliver(state);
	const click = (dataset: Record<string, string>) => root.fire('click', { closest: () => ({ disabled: false, dataset }) });
	return { root, sent, click };
}

const MODELS = { agents: [] };

describe('the attention line', () => {
	const signedOut: ControlState = { agents: [agent('a', { signedIn: 'no' })], server: SERVER, models: MODELS };

	it('names the agent and signs in with the card button hook, on every tab', () => {
		const { root, click } = mount(signedOut);

		expect(root.innerHTML).toContain('<div class="attention">');
		expect(root.innerHTML).toContain('Agent a needs you: sign in');
		expect(root.innerHTML).toMatch(/<button class="btn signal" data-action="signIn" data-agent="a">/);

		click({ action: 'showModels' });
		expect(root.innerHTML).toContain('class="attention"');
		expect(root.innerHTML).toContain('data-action="signIn" data-agent="a"');
	});

	it('disables the Sign in button while that agent is signing in', () => {
		const { root } = mount({ agents: [agent('a', { signedIn: 'no', busy: 'Signing in...' })], server: SERVER, models: MODELS });

		const attention = /<div class="attention">.*?<\/div>/s.exec(root.innerHTML)?.[0] ?? '';
		expect(attention).toContain('data-action="signIn" data-agent="a" disabled>');
	});

	it('escapes an error shown on the attention line', () => {
		const { root } = mount({ agents: [agent('a', { error: '<i>bad</i>' })], server: SERVER, models: MODELS });

		expect(root.innerHTML).toContain('&lt;i&gt;bad&lt;/i&gt;');
	});

	it('points a rejected key at its provider card, and Show switches to the agents view', () => {
		const { root, click } = mount({
			agents: [], server: SERVER, models: MODELS, providers: [provider('p', { keyStatus: 'rejected' })],
		});
		click({ action: 'showModels' });
		expect(root.innerHTML).not.toContain('data-provider-card');

		expect(root.innerHTML).toMatch(/<button class="btn signal" data-action="showCard" data-target="p">/);
		click({ action: 'showCard', target: 'p' });

		expect(root.innerHTML).toContain('data-provider-card="p"');
		expect(root.innerHTML).toMatch(/<button[^>]*data-action="showAgents"[^>]*aria-current="page"/);
	});

	it('is quiet, with no button, when nothing needs the user', () => {
		const { root } = mount({ agents: [agent('a')], server: SERVER, models: MODELS });

		expect(root.innerHTML).toContain('class="attention quiet"');
		expect(root.innerHTML).toContain('All agents ready');
		expect(root.innerHTML).not.toMatch(/class="attention[^"]*"[^]*?class="btn signal"/);
	});

	it('escapes the display name', () => {
		const { root } = mount({
			agents: [agent('a', { displayName: '<b>x</b>', signedIn: 'no' })], server: SERVER, models: MODELS,
		});

		expect(root.innerHTML).toContain('&lt;b&gt;x&lt;/b&gt;');
		expect(root.innerHTML).not.toContain('<b>x</b>');
	});
});

describe('Show on the attention line', () => {
	function stub() {
		const calls: string[] = [];
		return { calls, element: { scrollIntoView: () => calls.push('scroll'), focus: () => calls.push('focus') } };
	}

	it.each([
		['an agent card', 'a', 'section[data-agent="a"]', { agents: [agent('a', { error: 'boom' })] }],
		['an account row', 'a#2', '[data-account="a#2"]', { agents: [agent('a#2', { error: 'boom', accountOf: 'a', accountName: 'Work' })] }],
		['a provider card', 'p', 'section[data-provider-card="p"]', { agents: [], providers: [provider('p', { keyStatus: 'rejected' })] }],
	])('scrolls to and focuses %s', (_name, id, selector, state) => {
		const { root, click } = mount({ ...state, server: SERVER, models: MODELS });
		const { calls, element } = stub();
		root.found.set(selector, element);

		click({ action: 'showCard', target: id });

		expect(calls).toEqual(['scroll', 'focus']);
	});

	it('prefers the agent card over an account row of the same id', () => {
		const { root, click } = mount({ agents: [agent('a', { error: 'boom' })], server: SERVER, models: MODELS });
		const card = stub();
		const row = stub();
		root.found.set('section[data-agent="a"]', card.element);
		root.found.set('[data-account="a"]', row.element);

		click({ action: 'showCard', target: 'a' });

		expect(card.calls).toEqual(['scroll', 'focus']);
		expect(row.calls).toEqual([]);
	});
});

describe('the top bar', () => {
	it('shows a running server with its address in mono', () => {
		const { root } = mount({ agents: [], server: SERVER, models: MODELS });

		expect(root.innerHTML).toContain('class="tabs"');
		expect(root.innerHTML).toContain('dot ok');
		expect(root.innerHTML).toContain('Running');
		expect(root.innerHTML).toMatch(/class="mono"[^>]*>127\.0\.0\.1:8791</);
	});

	it('shows only the status and the start panel when the host reaches no server', () => {
		const { root } = mount({ agents: [agent('a', { signedIn: 'no' })], linkError: 'The server is not running.' });

		expect(root.innerHTML).not.toContain('class="tabs"');
		expect(root.innerHTML).not.toContain('class="attention');
		expect(root.innerHTML).toContain('dot signal');
		expect(root.innerHTML).toContain('Not running');
		expect(root.innerHTML).toContain('data-action="startServer"');
	});
});

describe('the Agents view order', () => {
	it('keeps shared ACP settings in the ACP section, before API Key providers', () => {
		const { root, click } = mount({
			agents: [agent('a')], server: SERVER, models: MODELS, providers: [provider('p')],
			globalSettings: [{ key: 'x', label: 'X', description: '', type: 'boolean', value: true, default: true }] as never,
		});

		const html = root.innerHTML;
		expect(html.indexOf('data-provider-card="p"')).toBeGreaterThan(html.indexOf('data-agent="a"'));
		expect(html.indexOf('Settings for all ACP agents')).toBeLessThan(html.indexOf('<h1>API Key providers</h1>'));
		expect(html).not.toContain('data-global="true"');
		click({ action: 'toggleSettings', agent: '*global' });
		expect(root.innerHTML.indexOf('data-global="true"')).toBeLessThan(root.innerHTML.indexOf('<h1>API Key providers</h1>'));
		expect(root.innerHTML).toContain('data-global="true"');
		click({ action: 'toggleSettings', agent: '*global' });
		expect(root.innerHTML).not.toContain('data-global="true"');
	});
});