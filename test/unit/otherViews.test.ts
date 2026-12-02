/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { renderDocsView } from '../../src/ui/docs';
import type { ControlAction, ControlState, ModelsView, ServerView, UsageHistoryView } from '../../src/ui/messages';
import { mountPage } from '../../src/ui/page';
import { renderModels, renderServerSettings, renderUsageView } from '../../src/ui/render';
import type { ControlTransport } from '../../src/ui/transport';

const MODELS: ModelsView = {
	agents: [
		{
			agentId: 'claude',
			provider: { name: 'Claude', default: 'Claude' },
			models: [{ value: 'sonnet', name: 'Sonnet', default: 'Sonnet' }, { value: 'opus', name: 'Opus', default: 'Opus' }],
		},
		{
			agentId: 'codex',
			provider: { name: 'Codex', default: 'Codex' },
			models: [{ value: 'gpt-5', name: 'GPT-5', default: 'GPT-5' }],
		},
	],
};

describe('the Models view', () => {
	const html = renderModels(MODELS);

	it('draws every group as a list with one row per model', () => {
		expect(html.match(/<ul class="models"/g)).toHaveLength(2);
		expect(html.match(/<li>/g)).toHaveLength(3);
	});

	it('sets the full model id in mono beside the name', () => {
		expect(html).toContain('<span class="sub mono" title="claude/sonnet">claude/sonnet</span>');
	});

	it('puts Rename and an icon Refresh models in the group header', () => {
		expect(html).toMatch(/<button class="btn sm" data-action="editNames" data-agent="claude"[^>]*>Rename<\/button>/);
		expect(html).toMatch(/<button class="btn icon sm" data-action="refreshModels" aria-label="Refresh models"[^>]*><svg[^>]*>.*?<\/svg><\/button>/);
		expect(html).not.toContain('✎');
	});

	it('keeps the editing hooks, with Save and Cancel as buttons', () => {
		const editing = renderModels(MODELS, undefined, { editing: 'claude' });
		expect(editing).toMatch(/class="btn primary sm" data-action="saveNames" data-agent="claude"/);
		expect(editing).toMatch(/class="btn sm" data-action="cancelNames" data-agent="claude"/);
		expect(editing.match(/<input class="field"/g)).toHaveLength(3);
	});
});

describe('the Usage view', () => {
	const view: UsageHistoryView = {
		retentionDays: 90,
		agents: [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }],
		workspaces: [{ id: '/repo/app', name: 'app' }],
		days: [{ d: '2026-11-09', w: 0, a: 0, v: [10, 100, 0, 20] }, { d: '2026-11-10', w: 0, a: 1, v: [1, 40, 0, 9] }],
		weeks: [],
		today: [],
		empty: false,
	};
	const html = renderUsageView(view, { range: '7', agents: new Set(['claude']), workspaces: new Set() });

	it('draws the ranges as a segmented control with the chosen one pressed', () => {
		expect(html).toContain('<div class="seg" role="group" aria-label="Range">');
		expect(html).toMatch(/data-action="setUsageRange" data-range="7" aria-pressed="true"/);
		expect(html).toMatch(/data-action="setUsageRange" data-range="30" aria-pressed="false"/);
		expect(html).toMatch(/data-range="all"/);
	});

	it('draws the agent and workspace filters as chips', () => {
		expect(html).toMatch(/<button class="chip" type="button" data-agent-filter="claude" aria-pressed="true">Claude<\/button>/);
		expect(html).toMatch(/<button class="chip" type="button" data-agent-filter="codex" aria-pressed="false">Codex<\/button>/);
		expect(html).toMatch(/<button class="chip" type="button" data-workspace-filter="\/repo\/app" aria-pressed="false">app<\/button>/);
		expect(html).not.toContain('type="checkbox"');
	});

	it('keeps the chart series classes', () => {
		for (const name of ['series-input', 'series-cache-read', 'series-cache-write', 'series-output']) {
			expect(html).toContain(`class="${name}"`);
		}
	});

	it('toggles a chip by clicking it', () => {
		const sent: ControlAction[] = [];
		let deliver: (state: ControlState) => void = () => undefined;
		const transport = {
			send: (action: ControlAction) => { sent.push(action); },
			onState: (listener: (state: ControlState) => void) => { deliver = listener; return () => undefined; },
		} as ControlTransport;
		const listeners = new Map<string, (event: unknown) => void>();
		const root = { innerHTML: '', addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener); } };
		mountPage(transport, root as unknown as HTMLElement);
		deliver({ agents: [], usage: view });
		listeners.get('click')?.({ target: { closest: () => ({ disabled: false, dataset: { action: 'showUsage' } }) } });

		const chip = (pressed: string) => ({ target: { closest: (selector: string) => selector.includes('data-agent-filter') ? { disabled: false, dataset: { agentFilter: 'claude' }, getAttribute: () => pressed } : null } });
		listeners.get('click')?.(chip('false'));
		expect(root.innerHTML).toMatch(/data-agent-filter="claude" aria-pressed="true"/);
		listeners.get('click')?.(chip('true'));
		expect(root.innerHTML).toMatch(/data-agent-filter="claude" aria-pressed="false"/);
	});
});

describe('the Server view', () => {
	const server: ServerView = { port: 8791, savedPort: 8791, url: 'http://127.0.0.1:8791/?token=abc', portFromEnv: false, alive: true };

	it('sets the base URL in mono and keeps the port hook', () => {
		const html = renderServerSettings(server, undefined);
		expect(html).toMatch(/class="[^"]*\bmono\b[^"]*"[^>]*>http:\/\/127\.0\.0\.1:8791\/v1</);
		expect(html).toMatch(/<input[^>]*data-server-port="true"/);
		expect(html).not.toContain('token=');
	});
});

describe('the Docs view', () => {
	const html = renderDocsView();

	it('draws each section as a disclosure with a chevron', () => {
		expect(html.match(/<details class="disclosure"/g)).toHaveLength(4);
		expect(html.match(/<summary>[^<]+<svg/g)).toHaveLength(4);
	});

	it('names no client in the Agent host section', () => {
		const section = html.match(/<details class="disclosure"><summary>Agent host[\s\S]*?<\/details>/)?.[0] ?? '';
		expect(section).toContain('Look again');
		expect(section).not.toMatch(/VS Code|Copilot|editor/i);
	});

	it('keeps code in pre', () => {
		expect(html).toContain('<pre><code>');
	});
});
