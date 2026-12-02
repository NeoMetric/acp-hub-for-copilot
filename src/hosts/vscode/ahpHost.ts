import * as vscode from 'vscode';
import type { HostServices } from '../../extension';
import { AHP_ROUTE, type ClientFoldersWire } from '../http/wire';
import { putClientFolders } from './serverClient';
import type { ServerEndpoint } from './serverLink';

const HOST_NAME = 'ACP Hub';

/** The names of the window's approval and mode pickers, which the server's sessions use for theirs. */
const PICKERS: NonNullable<ClientFoldersWire['pickers']> = {
	approval: { key: 'autoApprove', manual: 'default', allowAll: 'autoApprove' },
	mode: { key: 'mode', interactive: 'interactive', autopilot: 'autopilot' },
};

/** The WebSocket address of the server's Agent Host Protocol endpoint. */
export function ahpAddressOf(endpoint: ServerEndpoint): string {
	const url = new URL(endpoint.baseUrl);
	url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
	return `${url.origin}${AHP_ROUTE}`;
}

export interface AhpHostDeps {
	readonly services: HostServices;
	/** `vscode.chat.registerRemoteAgentHost`; absent when this VS Code does not offer the proposal. */
	readonly api?: typeof vscode.chat.registerRemoteAgentHost;
}

/**
 * Registers the hub as a remote agent host while the server is ready, and tells the server
 * which folders this window has open so its sessions start in them.
 */
export function registerAhpHost(deps: AhpHostDeps): vscode.Disposable {
	const { services, api } = deps;
	if (!api) {
		services.log('This VS Code has no remote agent host API; the ACP Hub agent host is off.', 'info');
		return { dispose: () => undefined };
	}

	let current: { endpoint: ServerEndpoint; registration: vscode.Disposable } | undefined;
	let disposed = false;

	const report = (endpoint: ServerEndpoint, folders: string[]): void => {
		const body: ClientFoldersWire = { clientId: vscode.env.sessionId, folders, ...(folders.length > 0 ? { pickers: PICKERS } : {}) };
		putClientFolders(endpoint, body).catch(error => {
			services.log(`Could not report the window's folders: ${error instanceof Error ? error.message : String(error)}`, 'debug');
		});
	};
	const reportFolders = (): void => {
		if (current) {
			report(current.endpoint, (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath));
		}
	};

	const apply = (endpoint: ServerEndpoint | undefined): void => {
		if (disposed) {
			return;
		}
		if (current && endpoint && current.endpoint.baseUrl === endpoint.baseUrl && current.endpoint.token === endpoint.token) {
			return;
		}
		if (current) {
			current.registration.dispose();
			current = undefined;
		}
		if (!endpoint) {
			return;
		}
		try {
			current = { endpoint, registration: api({ name: HOST_NAME, address: ahpAddressOf(endpoint), connectionToken: endpoint.token }) };
		} catch (error) {
			services.log(`Could not register the ACP Hub agent host: ${error instanceof Error ? error.message : String(error)}`, 'warn');
			return;
		}
		reportFolders();
	};

	const subscriptions = [
		services.onDidChangeEndpoint(apply),
		vscode.window.onDidChangeWindowState(state => {
			if (state.focused) {
				reportFolders();
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => reportFolders()),
	];
	services.endpoint().then(apply, () => undefined);

	return {
		dispose: () => {
			if (disposed) {
				return;
			}
			disposed = true;
			for (const subscription of subscriptions) {
				if (typeof subscription === 'function') {
					subscription();
				} else {
					subscription.dispose();
				}
			}
			if (current) {
				report(current.endpoint, []);
				current.registration.dispose();
				current = undefined;
			}
		},
	};
}
