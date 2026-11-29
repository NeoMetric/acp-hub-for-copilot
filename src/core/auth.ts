import { isExtraAccount } from './accounts';
import type { AgentAdapter, AuthMethodSpec, LaunchContext } from './adapter';

export interface TerminalOptions {
	name: string;
	shellPath: string;
	shellArgs: string[];
	env: Record<string, string>;
	/** Polled while the terminal is open; when it returns true the terminal is closed and the sign-in counts as done. */
	completed?: () => boolean;
}

/** Opens a terminal with these options and resolves when its program exits or the user closes it. */
export type TerminalRunner = (options: TerminalOptions) => Promise<void>;

export interface SignInDeps {
	ctx: LaunchContext;
	runTerminal: TerminalRunner;
	startAgent?(methodId?: string): Promise<boolean>;
}

export type SignInChoice =
	| { kind: 'terminal'; method: AuthMethodSpec }
	| { kind: 'browser'; method: AuthMethodSpec };

export type SignInResult = { ok: true } | { ok: false; message: string };

export interface KeyProblem {
	severity: 'error' | 'warning';
	message: string;
}

/** What the agent advertises for each method during `initialize`. */
export interface AdvertisedAuthMethod {
	id?: string;
	name?: string;
	description?: string;
	type?: string;
	args?: readonly unknown[];
}

/** Checks a typed provider key. An error blocks saving; a warning does not. */
export function validateApiKey(value: string, keyPrefix?: string): KeyProblem | undefined {
	const key = value.trim();
	if (key.length === 0) {
		return { severity: 'error', message: 'Enter the API key.' };
	}
	if (/\s/.test(key)) {
		return { severity: 'error', message: 'An API key has no spaces or line breaks.' };
	}
	if (keyPrefix && !key.startsWith(keyPrefix)) {
		return { severity: 'warning', message: `API keys usually start with "${keyPrefix}". You can continue if you are sure.` };
	}
	return undefined;
}

/** The argument lists the adapter allows a terminal sign-in to start with. */
function allowedCommands(adapter: AgentAdapter): string[][] {
	const commands: string[][] = [];
	for (const method of adapter.auth) {
		if (method.kind === 'oauth-browser' && method.terminalCommand && method.terminalCommand.length > 0) {
			commands.push(method.terminalCommand);
		}
	}
	return commands;
}

function startsWith(args: readonly string[], prefix: readonly string[]): boolean {
	if (args.length < prefix.length) {
		return false;
	}
	return prefix.every((part, index) => args[index] === part);
}

function isAllowedCommand(adapter: AgentAdapter, args: readonly string[]): boolean {
	return allowedCommands(adapter).some(prefix => startsWith(args, prefix));
}

/**
 * The terminal sign-in methods the agent advertised. Only commands that start
 * like one the adapter declared are accepted: whatever else a method asks to
 * run is not launched. Falls back to the adapter's own methods.
 */
export function terminalMethodsFrom(adapter: AgentAdapter, advertised: readonly AdvertisedAuthMethod[]): AuthMethodSpec[] {
	const methods: AuthMethodSpec[] = [];

	for (const method of advertised) {
		const args = method.args;
		if (method.type !== 'terminal' || !method.id || !Array.isArray(args)) {
			continue;
		}
		if (!args.every(arg => typeof arg === 'string')) {
			continue;
		}
		if (!isAllowedCommand(adapter, args as string[])) {
			continue;
		}
		methods.push({
			kind: 'oauth-browser',
			label: method.name ?? method.id,
			terminalCommand: args as string[],
		});
	}

	if (methods.length > 0) {
		return methods;
	}
	return adapter.auth.filter(method => method.kind === 'oauth-browser' && method.terminalCommand !== undefined);
}

/** Runs the adapter's own login command in a terminal and resolves when the terminal closes. */
export async function signInWithTerminal(
	adapter: AgentAdapter,
	method: AuthMethodSpec,
	ctx: LaunchContext,
	deps: { runTerminal: TerminalRunner },
): Promise<SignInResult> {
	if (method.kind !== 'oauth-browser' || !method.terminalCommand) {
		return { ok: false, message: `"${method.label}" has no terminal sign-in.` };
	}
	if (!isAllowedCommand(adapter, method.terminalCommand)) {
		return { ok: false, message: `"${method.label}" asks to run a command ${adapter.displayName} does not allow.` };
	}

	const startedAt = Date.now();
	// An extra account signs in to its own folder; the default account keeps the agent's own.
	const env = { ELECTRON_RUN_AS_NODE: '1', ...(isExtraAccount(adapter) && adapter.accounts ? adapter.accounts.environment(ctx.storageDir) : {}) };
	await deps.runTerminal({
		name: `${adapter.displayName} Sign In (${method.label})`,
		shellPath: process.execPath,
		shellArgs: [ctx.entryPath, ...method.terminalCommand],
		env,
		completed: adapter.signInCompleted ? () => adapter.signInCompleted!(startedAt, env) : undefined,
	});
	return { ok: true };
}

export async function signIn(adapter: AgentAdapter, choice: SignInChoice, deps: SignInDeps): Promise<SignInResult> {
	if (choice.kind === 'browser') {
		const declared = adapter.auth.some(method => method.kind === 'oauth-browser' && !method.terminalCommand && method.label === choice.method.label);
		if (!declared || !deps.startAgent) { return { ok: false, message: 'This browser sign-in is not available.' }; }
		const method = adapter.auth.find(item => item.kind === 'oauth-browser' && item.label === choice.method.label);
		const methodId = method?.kind === 'oauth-browser' ? method.agentMethodId : undefined;
		return await deps.startAgent(methodId) ? { ok: true } : { ok: false, message: 'Sign-in did not complete.' };
	}
	return signInWithTerminal(adapter, choice.method, deps.ctx, deps);
}
