/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * A just-big-enough stand-in for the `vscode` module, so the extension's own
 * logic can be unit tested outside the extension host. Anything it does not
 * cover is exercised by the smoke tests, which run in a real VS Code.
 */

type Listener<T> = (value: T) => unknown;

export class Disposable {
	constructor(private readonly callOnDispose: () => void = () => { }) { }

	dispose(): void {
		this.callOnDispose();
	}
}

export class EventEmitter<T> {
	private listeners = new Set<Listener<T>>();

	readonly event = (listener: Listener<T>): Disposable => {
		this.listeners.add(listener);
		return new Disposable(() => this.listeners.delete(listener));
	};

	fire(value: T): void {
		for (const listener of [...this.listeners]) {
			listener(value);
		}
	}

	dispose(): void {
		this.listeners.clear();
	}
}

export class CancellationTokenSource {
	private readonly emitter = new EventEmitter<void>();
	private cancelled = false;

	readonly token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: EventEmitter<void>['event'] };

	constructor() {
		const isCancelled = () => this.cancelled;
		this.token = {
			get isCancellationRequested() { return isCancelled(); },
			onCancellationRequested: this.emitter.event,
		};
	}

	cancel(): void {
		if (!this.cancelled) {
			this.cancelled = true;
			this.emitter.fire(undefined);
		}
	}

	dispose(): void {
		this.emitter.dispose();
	}
}

export enum LanguageModelChatMessageRole {
	User = 1,
	Assistant = 2,
}

export class LanguageModelTextPart {
	constructor(readonly value: string) { }
}

/** The proposed-API part a thinking chunk arrives in; VS Code 1.10x exposes it, older builds do not. */
export class LanguageModelThinkingPart {
	constructor(readonly value: string, readonly id?: string) { }
}

export class LanguageModelDataPart {
	constructor(readonly data: Uint8Array, readonly mimeType: string) { }

	static image(data: Uint8Array, mimeType: string): LanguageModelDataPart {
		return new LanguageModelDataPart(data, mimeType);
	}

	static json(value: unknown, mimeType = 'application/json'): LanguageModelDataPart {
		return new LanguageModelDataPart(new TextEncoder().encode(JSON.stringify(value)), mimeType);
	}
}

export class LanguageModelToolCallPart {
	constructor(readonly callId: string, readonly name: string, readonly input: object) { }
}

export class LanguageModelToolResultPart {
	constructor(readonly callId: string, readonly content: unknown[], readonly isError = false) { }
}

export class LanguageModelError extends Error { }

export class MarkdownString {
	value = '';

	constructor(value?: string, readonly supportThemeIcons?: boolean) {
		this.value = value ?? '';
	}

	appendMarkdown(value: string): this {
		this.value += value;
		return this;
	}
}

export class Uri {
	private constructor(readonly scheme: string, readonly fsPath: string) { }

	static file(path: string): Uri {
		return new Uri('file', path);
	}

	toString(): string {
		return `${this.scheme}://${this.fsPath}`;
	}
}

export class ChatToolInvocationPart {
	invocationMessage?: unknown;
	pastTenseMessage?: unknown;
	isConfirmed?: boolean;
	isComplete?: boolean;
	isError?: boolean;
	enablePartialUpdate?: boolean;
	toolSpecificData?: unknown;
	presentation?: string;
	subAgentInvocationId?: string;

	constructor(readonly toolName: string, readonly toolCallId: string, isError?: boolean) {
		this.isError = isError;
	}
}

export class ChatSubagentToolInvocationData {
	modelName?: string;

	constructor(public description?: string, public agentName?: string, public prompt?: string, public result?: string) { }
}

export class ChatResponseMarkdownPart {
	constructor(readonly value: MarkdownString | string) { }
}

export class ChatResponseCodeblockUriPart {
	constructor(readonly value: Uri, readonly isEdit?: boolean, readonly undoStopId?: string) { }
}

export class ChatResponseTextEditPart {
	constructor(readonly uri: Uri, readonly edits: unknown) { }
}

export class ThemeColor {
	constructor(readonly id: string) { }
}

export enum StatusBarAlignment { Left = 1, Right = 2 }
export enum ConfigurationTarget { Global = 1, Workspace = 2, WorkspaceFolder = 3 }
export enum ProgressLocation { Notification = 15 }
export enum InputBoxValidationSeverity { Info = 1, Warning = 2, Error = 3 }
export enum ColorThemeKind { Light = 1, Dark = 2, HighContrast = 3, HighContrastLight = 4 }

export interface MockStatusBarItem {
	name?: string;
	command?: string;
	text: string;
	tooltip?: MarkdownString;
	backgroundColor?: ThemeColor;
	visible: boolean;
	show(): void;
	hide(): void;
	dispose(): void;
}

/** Every status bar item created, in order, so a test can read what the user would see. */
export const statusBarItems: MockStatusBarItem[] = [];

export const window = {
	createStatusBarItem: (..._args: unknown[]): MockStatusBarItem => {
		const item: MockStatusBarItem = {
			text: '',
			visible: false,
			show() { item.visible = true; },
			hide() { item.visible = false; },
			dispose() { item.visible = false; },
		};
		statusBarItems.push(item);
		return item;
	},
	createOutputChannel: () => ({}),
	activeColorTheme: { kind: ColorThemeKind.Dark },
	onDidChangeActiveColorTheme: (_listener: () => void) => ({ dispose() {} }),
	showInformationMessage: async (..._args: unknown[]): Promise<unknown> => undefined,
	showWarningMessage: async (..._args: unknown[]): Promise<unknown> => undefined,
	showErrorMessage: async (..._args: unknown[]): Promise<unknown> => undefined,
	showInputBox: async (..._args: unknown[]): Promise<string | undefined> => undefined,
	showQuickPick: async (..._args: unknown[]): Promise<unknown> => undefined,
	withProgress: async <T>(_options: unknown, task: () => Promise<T>) => task(),
};

export const workspace = {
	workspaceFolders: undefined as undefined | Array<{ uri: { fsPath: string; toString(): string } }>,
	getConfiguration: () => ({ get: <T>(_key: string, fallback?: T) => fallback }),
	onDidChangeConfiguration: () => ({ dispose() {} }),
};
