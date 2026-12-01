/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { Log } from '../../../core/logging';
import type { ModelWire, RunOptionsWire } from '../../http/wire';
import type { PromptFiles } from '../promptFiles';
import { listModels } from '../serverClient';
import type { ServerEndpoint } from '../serverLink';
import { agentRunsHandler } from './handler';
import { historyOf } from './history';
import { RunItemStore, type RunItem } from './itemStore';
import { runModelsOf } from './models';
import { editPartsOf, toolPartOf } from './parts';
import { PRESET_GROUP, presetGroupsOf, presetName } from './presetGroup';
import { runsClient } from './runsClient';

const SESSION_TYPE = 'acp-hub';
const PARTICIPANT = SESSION_TYPE;
export const VENDOR = 'acp-hub-runs';
const HISTORY_MISSING = '_Part of this chat\'s history is no longer available._';

export interface AgentRunsDeps {
	readonly context: vscode.ExtensionContext;
	readonly endpoint: () => Promise<ServerEndpoint>;
	readonly promptFiles: PromptFiles;
	readonly log: Log;
}

/**
 * Registers the ACP Hub session type: its models, its chats, their history and the request handler.
 * When one registration is refused, the ones made before it are undone and the error is thrown.
 */
export function registerAgentRuns(deps: AgentRunsDeps): vscode.Disposable {
	const disposables: vscode.Disposable[] = [];
	try {
		build(deps, disposables);
	} catch (error) {
		for (const disposable of disposables) {
			disposable.dispose();
		}
		throw error;
	}
	return vscode.Disposable.from(...disposables);
}

function build(deps: AgentRunsDeps, disposables: vscode.Disposable[]): void {
	const { context, endpoint, log } = deps;
	const client = runsClient(endpoint);
	const store = new RunItemStore(context.globalState);
	/** The models of the provider's last list, by id. */
	const known = new Map<string, ModelWire>();
	let options: RunOptionsWire | undefined;
	const currentOptions = async (): Promise<RunOptionsWire> => {
		options = await client.options();
		return options;
	};

	const handler = agentRunsHandler({ client, items: store, promptFiles: deps.promptFiles, log, agentOf: modelId => known.get(modelId)?.acp?.account });

	disposables.push(vscode.lm.registerLanguageModelChatProvider(VENDOR, {
		provideLanguageModelChatInformation: async () => {
			try {
				const [models, runOptions] = await Promise.all([listModels(await endpoint()), currentOptions()]);
				const served = runModelsOf(models, runOptions);
				known.clear();
				for (const model of served) {
					known.set(model.id, model);
				}
				return served.flatMap(model => model.acp ? [{
					id: model.id,
					name: model.acp.name,
					family: model.acp.family,
					version: model.acp.version,
					detail: model.acp.detail,
					tooltip: model.acp.tooltip,
					maxInputTokens: model.acp.maxInputTokens,
					maxOutputTokens: model.acp.maxOutputTokens,
					capabilities: { toolCalling: true, imageInput: model.acp.imageInput },
					isUserSelectable: true,
					targetChatSessionType: SESSION_TYPE,
				}] : []);
			} catch (error) {
				log(`Could not list the models of the ACP Hub session type: ${error instanceof Error ? error.message : String(error)}`, 'warn');
				return [];
			}
		},
		provideLanguageModelChatResponse: () => Promise.reject(new Error('ACP Hub models answer only in ACP Hub sessions.')),
		provideTokenCount: (_model, text) => Promise.resolve(Math.ceil((typeof text === 'string' ? text.length : JSON.stringify(text).length) / 4)),
	}));
	// VS Code shows "No models available" for the session type until the extension has resolved its models.
	void vscode.lm.selectChatModels({ vendor: VENDOR }).then(undefined, error => log(`Could not resolve the ACP Hub models: ${error instanceof Error ? error.message : String(error)}`, 'warn'));

	const participant = vscode.chat.createChatParticipant(PARTICIPANT, handler);
	disposables.push(participant);

	const controller = vscode.chat.createChatSessionItemController(SESSION_TYPE, async () => {
		controller.items.replace(store.list().map(item => itemOf(controller, item)));
	});
	controller.newChatSessionItemHandler = async newItem => {
		const resource = `${SESSION_TYPE}:/${crypto.randomUUID()}`;
		const label = newItem.request.prompt.slice(0, 40) || 'New session';
		const stored = { resource, label, runs: [], created: Date.now() };
		await store.add(stored);
		const item = itemOf(controller, stored);
		controller.items.add(item);
		return item;
	};
	controller.getChatSessionInputState = async (resource, inputContext) => {
		const item = resource ? store.get(resource.toString()) : undefined;
		// Options read while no agent was ready list none; those are read again rather than kept.
		const runOptions = options?.agents.length ? options : await currentOptions().catch(() => undefined);
		const previous = inputContext.previousInputState?.groups.find(group => group.id === PRESET_GROUP)?.selected?.id;
		return controller.createChatSessionInputState(presetGroupsOf(runOptions, item?.preset, previous));
	};
	disposables.push(controller);

	disposables.push(vscode.chat.registerChatSessionContentProvider(SESSION_TYPE, {
		provideChatSessionContent: async resource => {
			const item = store.get(resource.toString());
			const logs = await Promise.all((item?.runs ?? []).map(runId => client.log(runId).catch(() => undefined)));
			const { turns, missing } = historyOf(logs, item?.edits);
			const history: Array<vscode.ChatRequestTurn2 | vscode.ChatResponseTurn2> = [];
			turns.forEach((turn, index) => {
				history.push(new vscode.ChatRequestTurn2(turn.prompt, undefined, [], PARTICIPANT, [], [], turn.requestId, undefined, undefined));
				const parts = turn.parts.flatMap(part => part.kind === 'markdown'
					? [new vscode.ChatResponseMarkdownPart(new vscode.MarkdownString(part.text))]
					: part.kind === 'edit' ? editPartsOf(part.card, part.files) : [toolPartOf(part.card, { history: true })]);
				if (missing && index === turns.length - 1) {
					parts.push(new vscode.ChatResponseMarkdownPart(new vscode.MarkdownString(`\n\n${HISTORY_MISSING}`)));
				}
				history.push(new vscode.ChatResponseTurn2(parts, {}, PARTICIPANT));
			});
			if (missing && turns.length === 0) {
				history.push(new vscode.ChatResponseTurn2([new vscode.ChatResponseMarkdownPart(new vscode.MarkdownString(HISTORY_MISSING))], {}, PARTICIPANT));
			}
			const chosen = item?.preset ? { id: item.preset, name: presetName(options, item.preset), locked: true } : undefined;
			return { history, requestHandler: handler, options: chosen ? { [PRESET_GROUP]: chosen } : undefined };
		},
	}, participant));
}

function itemOf(controller: vscode.ChatSessionItemController, stored: Pick<RunItem, 'resource' | 'label' | 'created'>): vscode.ChatSessionItem {
	const item = controller.createChatSessionItem(vscode.Uri.parse(stored.resource), stored.label);
	item.status = vscode.ChatSessionStatus.Completed;
	item.timing = { created: stored.created };
	return item;
}

