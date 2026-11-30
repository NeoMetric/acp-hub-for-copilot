/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path';
import type { RunPermissionOptionWire, RunReplyWire, RunRequestWire } from '../../http/wire';

export interface ApprovalPolicy {
	/** Global auto-approve, or an auto-approve permission level of the request. */
	readonly approveAll: boolean;
	/** `chat.tools.edits.autoApprove`: a path pattern set to `false` needs a card. */
	readonly editRules: Readonly<Record<string, boolean>>;
}

export interface RequestPorts {
	/** True only when the user answered yes. */
	confirm(title: string, message: string): Promise<boolean>;
	invokeTool(name: string, input: unknown): Promise<ToolResultWire>;
}

export type ToolResultWire = Extract<RunReplyWire, { toolResult: unknown }>['toolResult'];

const NO_IMPLEMENTATION = 'does not have an implementation registered';

/** Answers what a run's agent waits on, the way VS Code would answer it for its own agents. */
export class RequestAnswerer {

	constructor(
		private readonly ports: RequestPorts,
		private readonly policy: () => ApprovalPolicy,
		private readonly dropped: Set<string>,
	) { }

	async answer(request: RunRequestWire, cancelled: () => boolean): Promise<RunReplyWire> {
		if (request.kind === 'client_tool_call') {
			return { id: request.id, toolResult: await this.runTool(request.name, request.input) };
		}
		return { id: request.id, permission: await this.decide(request, cancelled) };
	}

	private async decide(request: Extract<RunRequestWire, { kind: 'permission' }>, cancelled: () => boolean): Promise<Extract<RunReplyWire, { permission: unknown }>['permission']> {
		if (cancelled()) {
			return reject(request.options);
		}
		if (!this.needsCard(request)) {
			return allow(request.options);
		}
		let allowed: boolean;
		try {
			allowed = await this.ports.confirm(request.title, request.detail ?? request.title);
		} catch {
			return reject(request.options);
		}
		return allowed && !cancelled() ? allow(request.options) : reject(request.options);
	}

	private needsCard(request: Extract<RunRequestWire, { kind: 'permission' }>): boolean {
		const policy = this.policy();
		if (policy.approveAll) {
			return false;
		}
		if (request.permissionKind !== 'edit') {
			return true;
		}
		const paths = (request.detail ?? '').split(',').map(part => part.trim()).filter(part => part.length > 0);
		return Object.entries(policy.editRules).some(([pattern, allowed]) => !allowed && paths.some(file => path.matchesGlob(file, pattern)));
	}

	private async runTool(name: string, input: unknown): Promise<ToolResultWire> {
		if (this.dropped.has(name)) {
			return errorResult(`The tool ${name} is not available in this chat.`);
		}
		try {
			return await this.ports.invokeTool(name, input);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes(NO_IMPLEMENTATION)) {
				this.dropped.add(name);
			}
			return errorResult(message);
		}
	}
}

function allow(options: readonly RunPermissionOptionWire[]): { optionId: string } | { cancelled: true } {
	const option = options.find(candidate => candidate.kind === 'allow_once') ?? options.find(candidate => candidate.kind === 'allow_always');
	return option ? { optionId: option.optionId } : { cancelled: true };
}

function reject(options: readonly RunPermissionOptionWire[]): { optionId: string } | { cancelled: true } {
	const option = options.find(candidate => candidate.kind === 'reject_once');
	return option ? { optionId: option.optionId } : { cancelled: true };
}

function errorResult(text: string): ToolResultWire {
	return { content: [{ type: 'text', text }], isError: true };
}
