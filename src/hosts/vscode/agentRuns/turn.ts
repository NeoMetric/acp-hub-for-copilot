/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AcpPromptSection, RunClientToolWire, RunContentBlockWire, RunEventWire, RunLogWire } from '../../http/wire';
import type { EditApplier } from './edits';
import type { RunItemStore } from './itemStore';
import { childCardId, unwrapChild, type RunRenderer } from './render';
import type { RequestAnswerer } from './requests';
import { RunClosedError, type RunsClient } from './runsClient';
import { transcriptOf } from './transcript';

/** What a turn needs from the outside; the editor binds it. */
export interface TurnPorts {
	readonly client: RunsClient;
	readonly items: RunItemStore;
	readonly answerer: RequestAnswerer;
	readonly renderer: RunRenderer;
	readonly edits: EditApplier;
}

export interface TurnInput {
	readonly resource: string;
	readonly model: string;
	readonly agentKey: string;
	readonly preset: string;
	readonly cwd: string;
	readonly prompt: RunContentBlockWire[];
	readonly clientTools: RunClientToolWire[];
	readonly instructions?: AcpPromptSection[];
	/** The id the editor gave this turn. */
	readonly requestId?: string;
}

/** The preset of a chat: the one its first turn stored, else the dropdown's selection; undefined when neither. */
export function presetFor(item: { readonly preset?: string } | undefined, selected: string | undefined): string | undefined {
	return item?.preset ?? selected;
}

/**
 * Runs one chat turn on the chat's current run. A new run carries the chat on when there is none yet,
 * when the model belongs to another agent, or when the run was closed; it opens with a transcript of
 * the earlier runs.
 */
export async function runTurn(ports: TurnPorts, input: TurnInput, signal: AbortSignal): Promise<{ stopReason: string }> {
	const item = ports.items.get(input.resource);
	if (!item) {
		throw new Error('This chat is not known to ACP Hub.');
	}
	const preset = presetFor(item, input.preset) ?? input.preset;
	let runId = item.runs.at(-1);
	let fresh = runId === undefined || item.agent !== input.agentKey;
	for (let attempt = 0; ; attempt++) {
		// A turn stopped before its prompt is sent must not be sent at all: the server could not cancel it.
		if (signal.aborted) {
			return { stopReason: 'cancelled' };
		}
		let prompt = input.prompt;
		if (fresh) {
			const earlier = ports.items.get(input.resource)?.runs ?? [];
			const logs = await Promise.all(earlier.map(id => ports.client.log(id).catch(() => undefined)));
			const transcript = transcriptOf(logs.filter((log): log is RunLogWire => log !== undefined));
			const created = await ports.client.create({ model: input.model, cwd: input.cwd, preset, clientTools: input.clientTools, instructions: input.instructions });
			runId = created.runId;
			await ports.items.appendRun(input.resource, runId);
			await ports.items.update(input.resource, { agent: input.agentKey, preset });
			if (transcript) {
				prompt = [{ type: 'text', text: transcript }, ...input.prompt];
			}
		}
		if (signal.aborted) {
			return { stopReason: 'cancelled' };
		}
		try {
			return await drive(ports, runId!, prompt, input.model, input.requestId, signal);
		} catch (error) {
			if (error instanceof RunClosedError && attempt === 0) {
				fresh = true;
				continue;
			}
			throw error;
		}
	}
}

async function drive(ports: TurnPorts, runId: string, prompt: RunContentBlockWire[], model: string, requestId: string | undefined, signal: AbortSignal): Promise<{ stopReason: string }> {
	let stopReason: string | undefined;
	let failure: string | undefined;
	const replies: Promise<void>[] = [];
	let cancelled = false;
	const cancel = (): void => {
		if (!cancelled) {
			cancelled = true;
			void ports.client.cancel(runId).catch(() => undefined);
		}
	};
	if (signal.aborted) {
		cancel();
	}
	signal.addEventListener('abort', cancel, { once: true });
	// The stream is read to its end even when the user cancels: the server ends the turn, and only then takes the next one.
	const reading = new AbortController();
	const onEvent = (wire: RunEventWire): void => {
		// A subagent's events come wrapped; its requests are answered on its own run, and its steps are drawn inside its card.
		const { event, child } = unwrapChild(wire);
		switch (event.type) {
			case 'update':
				ports.renderer.update(event.update, event.clientTool, {
					...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
					...(event.subagent === undefined ? {} : { subagent: event.subagent }),
					...(child === undefined ? {} : { child }),
				});
				break;
			case 'edit': {
				const edit = child ? { ...event.edit, toolCallId: childCardId(child.agentId, event.edit.toolCallId) } : event.edit;
				ports.renderer.edited(edit.toolCallId);
				ports.edits.apply(edit);
				break;
			}
			case 'request': {
				const { request } = event;
				const target = child?.agentId ?? runId;
				// The agent reads the files its next step needs, so the edits before this request land first:
				// a tool call waits to run, and a permission answer waits to be sent.
				const applied = ports.edits.idle();
				const answer = request.kind === 'client_tool_call'
					? applied.then(() => ports.answerer.answer(request, () => signal.aborted))
					: ports.answerer.answer(request, () => signal.aborted);
				replies.push(answer
					.then(async reply => {
						await applied;
						await ports.client.reply(target, reply);
					})
					.catch(() => undefined));
				break;
			}
			case 'end':
				if (!child) {
					stopReason = event.stopReason;
				}
				break;
			case 'error':
				if (!child) {
					failure = event.message;
				}
				break;
		}
	};
	try {
		await ports.client.prompt(runId, { prompt, model, ...(requestId === undefined ? {} : { requestId }) }, onEvent, reading.signal);
		await Promise.all(replies);
	} finally {
		signal.removeEventListener('abort', cancel);
		reading.abort();
		// Every file ends at the agent's version, even when the turn was stopped or failed.
		await ports.edits.idle();
		ports.renderer.finish();
	}
	if (failure !== undefined) {
		throw new Error(failure);
	}
	return { stopReason: stopReason ?? (signal.aborted ? 'cancelled' : 'end_turn') };
}
