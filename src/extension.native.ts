/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { activate as activateBase, hostServices } from './extension';
import { registerAhpHost } from './hosts/vscode/ahpHost';

export { deactivate } from './extension';

const PROPOSAL_REFUSED = 'CANNOT use API proposal';

/**
 * The entry of the native build: the normal extension, then the ACP Hub agent host. The
 * agent host uses a proposed API, so a VS Code that does not allow it leaves the rest working.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
	await activateBase(context);
	const services = hostServices();
	if (!services) {
		return;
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
