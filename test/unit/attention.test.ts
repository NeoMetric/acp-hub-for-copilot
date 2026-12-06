/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { attentionOf, readyCountOf } from '../../src/ui/attention';
import type { AgentCardState, ProviderCardState } from '../../src/ui/messages';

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

describe('attentionOf', () => {
	it('offers updates once per type, including hidden agents, before new installations', () => {
		const missing = agent('new', { install: 'not-installed', installAction: { kind: 'install', version: '1' } });
		const outdated = agent('old', { visible: false, installAction: { kind: 'update', version: '2' } });
		expect(attentionOf([missing, outdated])).toMatchObject({ kind: 'update', targetId: 'old', text: 'Agent old: ACP agent update available (2)' });
		expect(attentionOf([missing])).toMatchObject({ kind: 'install', targetId: 'new' });
		expect(attentionOf([{ ...missing, visible: false }])).toBeUndefined();
		expect(attentionOf([{ ...outdated, accountOf: 'base' }])).toBeUndefined();
		expect(attentionOf([{ ...outdated, busy: 'Installing...' }])).toBeUndefined();
	});

	it('names a signed-out agent that is installed, enabled and visible', () => {
		expect(attentionOf([agent('a', { signedIn: 'no' })])).toEqual({
			kind: 'signIn',
			targetId: 'a',
			name: 'Agent a',
			text: 'Agent a needs you: sign in',
		});
	});

	it('says why a signed-out agent has to sign in when it carries a notice', () => {
		const item = attentionOf([agent('a', { signedIn: 'no', signInNotice: 'Sign in once more.' })]);
		expect(item?.text).toBe('Agent a needs you: Sign in once more.');
		expect(item?.kind).toBe('signIn');
	});

	it('adds the account name on an account entry', () => {
		const item = attentionOf([agent('a#2', { signedIn: 'no', accountOf: 'a', accountName: 'Work' })]);
		expect(item?.name).toBe('Agent a#2 · Work');
		expect(item?.text).toBe('Agent a#2 · Work needs you: sign in');
	});

	it('names a blank-named account by its type alone, and never repeats a name', () => {
		const blank = attentionOf([agent('a', { signedIn: 'no', accountName: '' })]);
		expect(blank?.text).toBe('Agent a needs you: sign in');
		expect(blank?.name).not.toContain(' · ');
		const named = attentionOf([agent('a', { signedIn: 'no', accountName: 'Work' })]);
		expect(named?.text).toBe('Agent a · Work needs you: sign in');
	});

	it.each([
		['disabled', { enabled: false }],
		['not installed', { install: 'not-installed' as const }],
		['unknown sign-in', { signedIn: 'unknown' as const }],
	])('ignores an agent that is %s', (_label, over) => {
		expect(attentionOf([agent('a', { signedIn: 'no', ...over })])).toBeUndefined();
	});

	it('names an enabled provider whose key was rejected', () => {
		expect(attentionOf([], [provider('p', { keyStatus: 'rejected' })])).toEqual({
			kind: 'keyRejected',
			targetId: 'p',
			name: 'OpenAI · p',
			text: 'OpenAI · p: the key was rejected',
		});
	});

	it('ignores a disabled provider with a rejected key', () => {
		expect(attentionOf([], [provider('p', { keyStatus: 'rejected', enabled: false })])).toBeUndefined();
	});

	it('reports an agent error', () => {
		expect(attentionOf([agent('a', { error: 'Install failed' })])).toEqual({
			kind: 'error',
			targetId: 'a',
			name: 'Agent a',
			text: 'Agent a: Install failed',
		});
	});

	it('reports a provider error', () => {
		expect(attentionOf([], [provider('p', { error: 'Boom' })])?.text).toBe('OpenAI · p: Boom');
	});

	it('ignores the error of an agent that is not visible', () => {
		expect(attentionOf([agent('a', { error: 'x', visible: false })])).toBeUndefined();
	});

	it('ranks sign-in over a rejected key over an error', () => {
		const agents = [agent('e', { error: 'x' }), agent('s', { signedIn: 'no' })];
		const providers = [provider('p', { keyStatus: 'rejected' })];
		expect(attentionOf(agents, providers)?.kind).toBe('signIn');
		expect(attentionOf([agents[0]], providers)?.kind).toBe('keyRejected');
		expect(attentionOf([agents[0]], [])?.kind).toBe('error');
	});

	it('takes the first in list order within one kind, agents before providers', () => {
		expect(attentionOf([agent('a', { error: 'x' }), agent('b', { error: 'y' })], [provider('p', { error: 'z' })])?.targetId).toBe('a');
		expect(attentionOf([agent('a', { signedIn: 'no' }), agent('b', { signedIn: 'no' })])?.targetId).toBe('a');
		expect(attentionOf([], [provider('p', { error: 'z' }), provider('q', { error: 'w' })])?.targetId).toBe('p');
	});

	it('gives undefined when there is nothing to report', () => {
		expect(attentionOf([agent('a')], [provider('p')])).toBeUndefined();
		expect(attentionOf([])).toBeUndefined();
	});
});

describe('an agent with no account', () => {
	it('is named after a sign-in and before a rejected key, until an account is added or being added', () => {
		const empty = agent('a', { added: false });
		expect(attentionOf([agent('s', { signedIn: 'no' }), empty])?.kind).toBe('signIn');
		expect(attentionOf([empty], [provider('p', { keyStatus: 'rejected' })])).toMatchObject({ kind: 'addAccount', targetId: 'a', text: 'Agent a has no account yet' });
		expect(attentionOf([{ ...empty, adding: { name: 'Work', accountId: 'a', step: 'signIn' } }])).toBeUndefined();
		expect(attentionOf([empty, agent('a-work', { accountOf: 'a' })])).toBeUndefined();
		expect(attentionOf([{ ...empty, install: 'not-installed' }])).toBeUndefined();
	});

	it('is counted apart from the ready ones', () => {
		expect(readyCountOf([agent('a', { added: false }), agent('b')])).toEqual({ ready: 1, total: 1, needsSignIn: 0, needsAccount: 1 });
	});
});

describe('readyCountOf', () => {
	it('counts ready and signed-out among installed, enabled, visible entries', () => {
		const agents = [agent('a'), agent('b'), agent('c', { signedIn: 'no' })];
		expect(readyCountOf(agents)).toEqual({ ready: 2, total: 3, needsSignIn: 1, needsAccount: 0 });
	});

	it('leaves out entries that are disabled, hidden or not installed', () => {
		const agents = [
			agent('a'),
			agent('b', { enabled: false }),
			agent('c', { visible: false }),
			agent('d', { install: 'not-installed' }),
		];
		expect(readyCountOf(agents)).toEqual({ ready: 1, total: 1, needsSignIn: 0, needsAccount: 0 });
	});

	it('does not count an entry with an error as ready', () => {
		expect(readyCountOf([agent('a', { error: 'x' }), agent('b')])).toEqual({ ready: 1, total: 2, needsSignIn: 0, needsAccount: 0 });
	});
});
