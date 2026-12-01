/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Log } from '../../../core/logging';
import type { AcpPromptSection, RunClientToolWire, RunContentBlockWire } from '../../http/wire';
import type { PromptFiles } from '../promptFiles';
import { EditApplier, type EditPorts } from './edits';
import { instructionFilesSection } from '../promptSections';
import type { RunItemStore } from './itemStore';
import { toolPartOf } from './parts';
import { lockedPresetGroup, PRESET_GROUP } from './presetGroup';
import { RunRenderer, type RunSurface } from './render';
import { RequestAnswerer, type ApprovalPolicy, type RequestPorts, type ToolResultWire } from './requests';
import type { RunsClient } from './runsClient';
import { categoryOf } from './toolCategories';
import { presetFor, runTurn } from './turn';

const CONFIRMATION_TOOL = 'vscode_get_confirmation';
const VSCODE_SUBAGENT_TOOL = 'runSubagent';
/** The `permissionLevel` values that approve every tool call. */
const AUTO_APPROVE_LEVELS: readonly string[] = ['autoApprove', 'autopilot'];

export interface HandlerDeps {
	readonly client: RunsClient;
	readonly items: RunItemStore;
	readonly promptFiles: PromptFiles;
	readonly log: Log;
	/** The key of the agent a model id belongs to, from the provider's last list. */
	agentOf(modelId: string): string | undefined;
}

/** The chat request handler of the ACP Hub session type: it runs the turn on the chat's run. */
export function agentRunsHandler(deps: HandlerDeps): vscode.ChatRequestHandler {
	/** The client tools that proved to have no implementation, by chat. */
	const droppedByChat = new Map<string, Set<string>>();
	/** The names of the subagents a chat has seen, by id, so a later turn can name a background one. */
	const agentNamesByChat = new Map<string, Map<string, string>>();

	return async (request, chatContext, stream, token) => {
		const abort = new AbortController();
		const cancellation = token.onCancellationRequested(() => abort.abort());
		if (token.isCancellationRequested) {
			abort.abort();
		}
		try {
			const resource = (chatContext.chatSessionContext?.chatSessionItem.resource ?? request.sessionResource)?.toString();
			if (!resource) {
				throw new Error('This request does not belong to an ACP Hub chat.');
			}
			const agentKey = deps.agentOf(request.model.id);
			if (agentKey === undefined) {
				throw new Error(`"${request.model.name}" is not an ACP Hub model; pick one of its models.`);
			}
			if (!deps.items.get(resource)) {
				await deps.items.add({ resource, label: request.prompt.slice(0, 40) || 'New session', runs: [], created: Date.now() });
			}
			// The dropdown picks the preset for the first turn only; after that the chat's own preset wins.
			const selected = chatContext.chatSessionContext?.inputState.groups.find(group => group.id === PRESET_GROUP)?.selected?.id;
			const preset = presetFor(deps.items.get(resource), selected) ?? await defaultPresetOf(deps.client, agentKey);

			let dropped = droppedByChat.get(resource);
			if (!dropped) {
				dropped = new Set();
				droppedByChat.set(resource, dropped);
			}
			const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
			const files = await deps.promptFiles.get(folders);
			const section = instructionFilesSection(files, undefined);
			const instructions: AcpPromptSection[] = section ? [section] : [];

			const answerer = new RequestAnswerer(portsOf(request, token), () => policyOf(request), dropped);
			let agentNames = agentNamesByChat.get(resource);
			if (!agentNames) {
				agentNames = new Map();
				agentNamesByChat.set(resource, agentNames);
			}
			const renderer = new RunRenderer(surfaceOf(stream), { live: true, agentNames });
			const clientTools = clientToolsOf(request.tools, dropped);

			const edits = new EditApplier(editPortsOf(stream), message => deps.log(message, 'warn'), (toolCallId, file, editId) => {
				deps.items.addEdit(resource, toolCallId, file, editId).catch(error => deps.log(`Could not store an edit id: ${error instanceof Error ? error.message : String(error)}`, 'warn'));
			});

			await runTurn({ client: deps.client, items: deps.items, answerer, renderer, edits }, {
				resource,
				model: request.model.id,
				agentKey,
				preset,
				cwd: folders[0] ?? os.homedir(),
				prompt: await promptOf(request),
				clientTools,
				instructions,
				requestId: request.id,
			}, abort.signal);
			await lockPreset(deps, chatContext.chatSessionContext?.inputState, deps.items.get(resource)?.preset);
			return {};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.log(`An ACP Hub turn failed: ${message}`, 'warn');
			return { errorDetails: { message } };
		} finally {
			cancellation.dispose();
		}
	};
}

/**
 * The tools of a request that a run is offered: the enabled ones that did not prove to have no
 * implementation. VS Code's own subagent tool is left out, as the hub gives every agent its own.
 */
export function clientToolsOf(tools: ReadonlyMap<vscode.LanguageModelToolInformation, boolean>, dropped: ReadonlySet<string>): RunClientToolWire[] {
	return [...tools]
		.filter(([, on]) => on)
		.map(([tool]) => tool)
		.filter(tool => tool.name !== VSCODE_SUBAGENT_TOOL && !dropped.has(tool.name))
		.map(tool => ({ name: tool.name, description: tool.description, inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>, ...categoryOf(tool) }));
}

/** Shows the chat's preset as chosen and locked in the live dropdown; a proposed API, so a refusal is only logged. */
async function lockPreset(deps: HandlerDeps, inputState: vscode.ChatSessionInputState | undefined, preset: string | undefined): Promise<void> {
	if (!inputState || !preset) {
		return;
	}
	try {
		const name = (await deps.client.options().catch(() => undefined))?.presets.find(candidate => candidate.id === preset)?.name ?? preset;
		inputState.groups = [lockedPresetGroup(preset, name)];
	} catch (error) {
		deps.log(`Could not lock the tool preset of a chat: ${error instanceof Error ? error.message : String(error)}`, 'debug');
	}
}

/** The preset a chat starts on when none was chosen: the agent's tools when it offers them. */
async function defaultPresetOf(client: RunsClient, agentKey: string): Promise<string> {
	const offered = (await client.options()).agents.find(agent => agent.key === agentKey)?.presets ?? [];
	return offered.includes('agent-tools') ? 'agent-tools' : 'client-tools';
}

function policyOf(request: vscode.ChatRequest): ApprovalPolicy {
	const config = vscode.workspace.getConfiguration('chat.tools');
	return {
		approveAll: config.get('global.autoApprove') === true || (request.permissionLevel !== undefined && AUTO_APPROVE_LEVELS.includes(request.permissionLevel)),
		editRules: config.get<Record<string, boolean>>('edits.autoApprove') ?? {},
	};
}

function portsOf(request: vscode.ChatRequest, token: vscode.CancellationToken): RequestPorts {
	return {
		confirm: async (title, message) => {
			const result = await vscode.lm.invokeTool(CONFIRMATION_TOOL, { input: { title, message, confirmationType: 'basic' }, toolInvocationToken: request.toolInvocationToken }, token);
			const first = result.content[0];
			return first instanceof vscode.LanguageModelTextPart && first.value.toLowerCase() === 'yes';
		},
		invokeTool: async (name, input) => {
			const result = await vscode.lm.invokeTool(name, { input: input as object, toolInvocationToken: request.toolInvocationToken }, token);
			const content: ToolResultWire['content'] = [];
			for (const part of result.content) {
				if (part instanceof vscode.LanguageModelTextPart) {
					content.push({ type: 'text', text: part.value });
				} else if (part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith('image/')) {
					content.push({ type: 'image', data: Buffer.from(part.data).toString('base64'), mimeType: part.mimeType });
				} else if (!(part instanceof vscode.LanguageModelDataPart)) {
					content.push({ type: 'text', text: JSON.stringify(part) });
				}
			}
			return { content };
		},
	};
}

function editPortsOf(stream: vscode.ChatResponseStream): EditPorts {
	return {
		read: async path => {
			try {
				return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(path))).toString('utf8');
			} catch (error) {
				if ((error as { code?: unknown }).code === 'FileNotFound') {
					return null;
				}
				throw error;
			}
		},
		write: async (path, text) => {
			const uri = vscode.Uri.file(path);
			if (text === null) {
				await vscode.workspace.fs.delete(uri, { useTrash: false });
			} else {
				await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
			}
		},
		externalEdit: async (path, change) => {
			let ran = false;
			const tracked = (): Promise<void> => { ran = true; return change(); };
			try {
				return await stream.externalEdit(vscode.Uri.file(path), tracked);
			} catch (error) {
				// Without the proposal the edit is still made, just not tracked for Keep and Undo.
				if (ran) {
					throw error;
				}
				await change();
				return undefined;
			}
		},
	};
}

function surfaceOf(stream: vscode.ChatResponseStream): RunSurface {
	return {
		markdown: text => stream.markdown(text),
		thinking: text => stream.push(new vscode.ChatResponseThinkingProgressPart(text)),
		toolCard: card => stream.push(toolPartOf(card)),
		plan: entries => stream.markdown(`\n${entries.map(entry => `- [${entry.status === 'completed' ? 'x' : ' '}] ${entry.content}`).join('\n')}\n`),
	};
}

/** The user's text, then what they attached. */
async function promptOf(request: vscode.ChatRequest): Promise<RunContentBlockWire[]> {
	const blocks: RunContentBlockWire[] = [{ type: 'text', text: request.prompt }];
	for (const reference of request.references) {
		const value: unknown = reference.value;
		if (value instanceof vscode.Uri) {
			blocks.push({ type: 'resource_link', uri: value.toString(), name: path.basename(value.fsPath) });
		} else if (value instanceof vscode.Location) {
			let selected = '';
			try {
				selected = (await vscode.workspace.openTextDocument(value.uri)).getText(value.range);
			} catch {
				// A file that cannot be read is still named.
			}
			blocks.push({ type: 'text', text: `${value.uri.fsPath}:${value.range.start.line + 1}-${value.range.end.line + 1}\n${selected}` });
		} else if (typeof value === 'string') {
			blocks.push({ type: 'text', text: value });
		}
	}
	return blocks;
}
