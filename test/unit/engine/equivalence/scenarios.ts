/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { type Client, type Mode, type World } from './client';

/** One scripted chat, replayed for every agent; its requests must lead to the decisions recorded for it. */
export interface Scenario {
	readonly name: string;
	readonly mode: Mode;
	run(world: World, chat: Client): Promise<void>;
}

async function turns(chat: Client, count: number): Promise<void> {
	for (let index = 1; index <= count; index++) {
		await chat.send(`question ${index}`);
	}
}

const base: Array<{ name: string; modes: Mode[]; run(world: World, chat: Client): Promise<void> }> = [
	{
		name: 'edit-last', modes: ['vscode', 'cli'], run: async (_world, chat) => {
			await turns(chat, 3);
			await chat.editLast('question 3, reworded');
			await chat.send('question 4');
		},
	},
	{
		name: 'edit-middle', modes: ['vscode', 'cli'], run: async (_world, chat) => {
			await turns(chat, 3);
			await chat.editAt(2, 'question 2, reworded');
			await chat.send('question 5');
		},
	},
	{
		name: 'back-to-original', modes: ['vscode'], run: async (_world, chat) => {
			await turns(chat, 3);
			const original = chat.snapshot();
			await chat.editAt(2, 'question 2, reworded');
			chat.restore(original);
			await chat.send('question 4');
		},
	},
	{
		name: 'fork-new-id', modes: ['vscode', 'cli'], run: async (_world, chat) => {
			await turns(chat, 3);
			await chat.forkTo('chat-2', 3).send('question 3, in the fork');
			await chat.forkTo('chat-3').send('question 4, in a copy');
		},
	},
	{
		name: 'edit-first', modes: ['vscode'], run: async (_world, chat) => {
			await turns(chat, 2);
			// A changed opening changes the chat's key, so it arrives as another chat.
			const edited = chat.forkTo('chat-edited', 1);
			await edited.send('question 1, reworded');
			await edited.send('question 2');
		},
	},
	{
		name: 'tool-turn', modes: ['vscode', 'cli'], run: async (world, chat) => {
			world.agent.script({ call: 'read', before: 'Let me look.' }, { call: 'write' }, { say: 'Found and fixed it.' });
			await chat.send('question 1');
			await chat.results();
			await chat.results();
			await chat.send('question 2');
			await chat.editLast('question 2, reworded');
		},
	},
	{
		name: 'abandoned-rewritten-results', modes: ['vscode'], run: async (world, chat) => {
			world.agent.script({ call: 'read' }, { say: 'done' });
			await chat.send('question 1');
			chat.history.push(...chat.cancelledResults());
			await chat.send('question 2');
			await chat.send('question 3');
		},
	},
	{
		name: 'cancelled-call', modes: ['vscode'], run: async (world, chat) => {
			world.agent.script({ call: 'read' }, { call: 'write' }, { say: 'done' });
			await chat.send('question 1');
			await chat.results();
			chat.dropLastCalls();
			await chat.resend();
			await chat.send('question 2');
		},
	},
	{
		name: 'model-switch', modes: ['vscode'], run: async (_world, chat) => {
			await turns(chat, 1);
			chat.otherModel('question 2', 'Another model answered this.');
			await chat.send('question 3');
			await chat.send('question 4');
		},
	},
	{
		name: 'compaction', modes: ['vscode'], run: async (_world, chat) => {
			await turns(chat, 2);
			chat.compact();
			await chat.send('question 3');
		},
	},
	{
		name: 'notice-pending', modes: ['vscode'], run: async (world, chat) => {
			world.agent.script({ call: 'read' }, { say: 'done' });
			await chat.send('question 1');
			await chat.results(chat.notice());
			await chat.send('question 2');
		},
	},
	{
		name: 'skill-pending', modes: ['vscode'], run: async (world, chat) => {
			world.agent.script({ call: 'skill' }, { say: 'done' });
			await chat.send('question 1');
			await chat.results([chat.skillContext()]);
			await chat.send('question 2');
		},
	},
	{
		name: 'typed-while-tools-run', modes: ['vscode'], run: async (world, chat) => {
			world.agent.script({ call: 'read' }, { say: 'done' });
			await chat.send('question 1');
			await chat.results([chat.userEntry('also check the tests')]);
			await chat.send('question 2');
		},
	},
	{
		name: 'stop-before-output', modes: ['vscode', 'cli'], run: async (world, chat) => {
			await turns(chat, 1);
			world.agent.script({ stop: '' });
			await chat.send('question 2', { stop: true });
			await chat.send('question 3');
		},
	},
	{
		name: 'stop-before-output-deferred', modes: ['vscode'], run: async (world, chat) => {
			chat.deferred = true;
			await turns(chat, 1);
			world.agent.script({ stop: '' });
			await chat.send('question 2', { stop: true });
			await chat.send('question 3');
		},
	},
	{
		name: 'retry-no-output', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 1);
			world.agent.script({ stop: '' });
			await chat.send('question 2', { stop: true });
			await chat.retry();
		},
	},
	{
		name: 'stopped-mid-stream', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 1);
			world.agent.script({ stop: 'half an answer' });
			await chat.send('question 2', { stop: true, keepPartial: true });
			await chat.send('question 3');
		},
	},
	{
		name: 'stopped-mid-stream-dropped', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 1);
			world.agent.script({ stop: 'half an answer' });
			await chat.send('question 2', { stop: true });
			await chat.send('question 3');
		},
	},
	{
		name: 'failed-after-text', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 1);
			world.agent.script({ fail: 'half an answer' });
			await chat.send('question 2');
			await chat.retry();
		},
	},
	{
		name: 'failed-before-text', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 1);
			world.agent.script({ fail: '' });
			await chat.send('question 2');
			await chat.retry();
			await chat.send('question 3');
		},
	},
	{
		name: 'v2-resume', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 2);
			await world.reload();
			await chat.send('question 3');
		},
	},
	{
		name: 'v2-edit-middle', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 3);
			await world.reload();
			await chat.editAt(2, 'question 2, reworded');
		},
	},
	{
		name: 'v2-fork-new-id', modes: ['vscode'], run: async (world, chat) => {
			await turns(chat, 3);
			await world.reload();
			await chat.forkTo('chat-2', 3).send('question 3, in the fork');
		},
	},
	{
		name: 'mode-switch', modes: ['vscode'], run: async (_world, chat) => {
			await turns(chat, 1);
			chat.modeInstructions = 'You are in plan mode.';
			await chat.send('question 2');
			await chat.send('question 3');
		},
	},
	{
		name: 'tool-toggle', modes: ['vscode'], run: async (_world, chat) => {
			await turns(chat, 1);
			chat.tools = ['read'];
			await chat.send('question 2');
			await chat.send('question 3');
		},
	},
	{
		name: 'cli-instructions', modes: ['cli'], run: async (_world, chat) => {
			chat.sendsInstructions = true;
			await turns(chat, 2);
		},
	},
	{
		name: 'cli-selection-rewrap', modes: ['cli'], run: async (_world, chat) => {
			chat.rewrapSelection = true;
			await turns(chat, 3);
		},
	},
];

export const SCENARIOS: Scenario[] = base.flatMap(scenario => scenario.modes.map(mode => ({
	name: scenario.modes.length > 1 ? `${scenario.name}.${mode}` : scenario.name,
	mode,
	run: scenario.run,
})));
