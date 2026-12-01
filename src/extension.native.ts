/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { activate as activateBase, hostServices } from './extension';
import { registerAhpHost } from './hosts/vscode/ahpHost';
import { registerAgentRuns, VENDOR as RUNS_VENDOR } from './hosts/vscode/agentRuns/register';

export { deactivate } from './extension';

const PROPOSAL_REFUSED = 'CANNOT use API proposal';

const ARGV_NOTICE = 'ACP Hub sessions need VS Code to allow this extension\'s proposed APIs. Add "enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"] to argv.json (Command Palette → "Preferences: Configure Runtime Arguments"), then restart VS Code.';

/**
 * The entry of the native build: the normal extension, then the ACP Hub session type. The
 * session type uses proposed APIs, so a VS Code that does not allow them leaves the rest working.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
	// The base rewrites the installed manifest's vendors at start; without this the next start no longer knows the session type's models.
	await activateBase(context, { keptVendors: [RUNS_VENDOR] });
	const services = hostServices();
	if (!services) {
		return;
	}
	try {
		context.subscriptions.push(registerAgentRuns({ context, endpoint: services.endpoint, promptFiles: services.promptFiles, log: services.log }));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes(PROPOSAL_REFUSED)) {
			services.log(`The ACP Hub session type is off: ${message}`, 'warn');
			void vscode.window.showInformationMessage(ARGV_NOTICE);
		} else {
			services.log(`Could not register the ACP Hub session type: ${message}`, 'error');
		}
	}
	try {
		context.subscriptions.push(registerAhpHost({ services, api: vscode.chat.registerRemoteAgentHost }));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes(PROPOSAL_REFUSED)) {
			services.log(`The ACP Hub agent host is off: ${message}`, 'warn');
		} else {
			services.log(`Could not register the ACP Hub agent host: ${message}`, 'error');
		}
	}
}
