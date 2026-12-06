import * as fs from 'node:fs';
import * as path from 'node:path';
import { isExtraAccount, typeIdOf } from './accounts';
import type { AgentAdapter, AgentSettings, InstallContext } from './adapter';
import type { Log } from './logging';
import { NpmInstaller } from './npmInstaller';

export type InstallState = 'installed' | 'not-installed';

/** A managed runtime operation offered to a user, never performed by a status probe. */
export interface AgentInstallAction {
	kind: 'install' | 'update';
	version: string;
}

/** Where an agent's files go and where the extension's own files are. */
export interface InstallEnvironment {
	/** The extension's global storage folder; each agent gets a folder of its own inside. */
	storageDir: string;
	/** The folder the extension is installed in. */
	extensionDir: string;
	settings?: AgentSettings;
	log: Log;
	progress(message: string, fraction?: number): void;
}

export interface InstallResult {
	entryPath: string;
	installDir: string;
}

/** Updates for one install invocation, delivered in order to its caller. */
export type InstallProgress =
	| { agentId: string; state: 'started' | 'completed' }
	| { agentId: string; state: 'progress'; message: string; fraction?: number }
	| { agentId: string; state: 'failed'; error: unknown };

export type InstallProgressReporter = (update: InstallProgress) => void;

function npmInstallerFor(adapter: AgentAdapter, env: InstallEnvironment, progress?: (message: string, fraction?: number) => void): NpmInstaller | undefined {
	const spec = adapter.install;
	if (spec.kind !== 'npm') {
		return undefined;
	}
	return new NpmInstaller(
		path.join(env.storageDir, typeIdOf(adapter)),
		path.join(env.extensionDir, spec.manifestDirectory),
		spec.packageName,
		spec.version,
		env.log,
		spec.entry,
		progress,
	);
}

/** The version folder under the installer's root that holds the entry, and with it `node_modules`. */
function npmInstallDir(installer: NpmInstaller, entry: string): string {
	return path.join(installer.root, path.relative(installer.root, entry).split(path.sep)[0]);
}

function contextFor(adapter: AgentAdapter, env: InstallEnvironment): InstallContext {
	return { storageDir: path.join(env.storageDir, typeIdOf(adapter)), log: env.log, progress: env.progress };
}

/** Looks for `command` in the folders of PATH; on Windows also with each PATHEXT extension. */
export function findOnPath(command: string, pathVariable = process.env.PATH ?? '', extensions = process.env.PATHEXT ?? '.EXE;.CMD;.BAT'): string | undefined {
	const suffixes = process.platform === 'win32' ? ['', ...extensions.split(';').filter(ext => ext.length > 0)] : [''];

	for (const folder of pathVariable.split(path.delimiter)) {
		if (folder.length === 0) {
			continue;
		}
		for (const suffix of suffixes) {
			const candidate = path.join(folder, command + suffix);
			if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
				return candidate;
			}
		}
	}
	return undefined;
}

/** The entry of an installed agent, or `undefined` when it is not installed. */
export async function findInstalled(adapter: AgentAdapter, env: InstallEnvironment): Promise<InstallResult | undefined> {
	const override = adapter.findCommandOverride?.(env.settings ?? {});
	if (override) { return { entryPath: override, installDir: '' }; }
	const spec = adapter.install;

	if (spec.kind === 'npm') {
		const installer = npmInstallerFor(adapter, env);
		const entry = await installer?.findUsable();
		return entry && installer ? { entryPath: entry, installDir: npmInstallDir(installer, entry) } : undefined;
	}
	if (spec.kind === 'download') {
		const context = contextFor(adapter, env);
		const program = await spec.find(context);
		return program ? { entryPath: program, installDir: path.dirname(program) } : undefined;
	}
	const found = findOnPath(spec.command);
	return found ? { entryPath: found, installDir: '' } : undefined;
}

/** Whether an older install of the agent is in use and the current version still has to be fetched. A command the user set is never replaced. */
export async function needsUpdate(adapter: AgentAdapter, env: InstallEnvironment): Promise<boolean> {
	const spec = adapter.install;
	if (adapter.findCommandOverride?.(env.settings ?? {})) {
		return false;
	}
	if (spec.kind === 'npm') {
		const installer = npmInstallerFor(adapter, env)!;
		return !await installer.findInstalled() && !!await installer.findUsable();
	}
	return spec.kind === 'download' && spec.needsUpdate ? spec.needsUpdate(contextFor(adapter, env)) : false;
}

/** One discovery pathway for every managed installer, including agents added to the registry later. */
export async function getInstallAction(adapter: AgentAdapter, env: InstallEnvironment): Promise<AgentInstallAction | undefined> {
	const spec = adapter.install;
	if (isExtraAccount(adapter) || spec.kind === 'existing-cli' || adapter.findCommandOverride?.(env.settings ?? {})) {
		return undefined;
	}
	if (!await findInstalled(adapter, env)) {
		return { kind: 'install', version: spec.version };
	}
	return await needsUpdate(adapter, env) ? { kind: 'update', version: spec.version } : undefined;
}

export async function getInstallState(adapter: AgentAdapter, env: InstallEnvironment): Promise<InstallState> {
	return (await findInstalled(adapter, env)) ? 'installed' : 'not-installed';
}

/** Whether the extension put the agent on the machine, so it can take it off again. An existing CLI is not ours to remove. */
export function canUninstall(adapter: AgentAdapter): boolean {
	return adapter.install.kind !== 'existing-cli';
}

/** Deletes the agent's folder in the extension's global storage, including its state. The caller stops the agent first. */
export async function uninstallAgent(adapter: AgentAdapter, env: InstallEnvironment): Promise<void> {
	if (isExtraAccount(adapter)) {
		// An account copy shares the type's program folder, which this would delete.
		throw new Error(`${adapter.displayName} is an account; remove the account instead of uninstalling.`);
	}
	if (!canUninstall(adapter)) {
		throw new Error(`${adapter.displayName} was not installed by this extension.`);
	}
	// Windows keeps a program's files locked for a moment after it exits.
	await fs.promises.rm(path.join(env.storageDir, typeIdOf(adapter)), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	env.log(`Uninstalled ${adapter.displayName}`);
}

/** Installs the agent unless it is already there. An existing CLI cannot be installed from here. */
export async function installAgent(adapter: AgentAdapter, env: InstallEnvironment, report?: InstallProgressReporter): Promise<InstallResult> {
	const emit = (update: InstallProgress) => {
		try { report?.(update); } catch { /* Observers must not affect installation. */ }
	};
	const progress = (message: string, fraction?: number) => {
		env.progress(message, fraction);
		emit({ agentId: adapter.id, state: 'progress', message, fraction });
	};
	emit({ agentId: adapter.id, state: 'started' });
	try {
		const result = await performInstall(adapter, { ...env, progress });
		emit({ agentId: adapter.id, state: 'completed' });
		return result;
	} catch (error) {
		emit({ agentId: adapter.id, state: 'failed', error });
		throw error;
	}
}

async function performInstall(adapter: AgentAdapter, env: InstallEnvironment): Promise<InstallResult> {
	const spec = adapter.install;

	if (spec.kind === 'npm') {
		const installer = npmInstallerFor(adapter, env, env.progress);
		if (!installer) {
			throw new Error('No npm installer for this agent.');
		}
		const entry = await installer.install();
		return { entryPath: entry, installDir: npmInstallDir(installer, entry) };
	}
	if (spec.kind === 'download') {
		const program = await spec.install(contextFor(adapter, env));
		return { entryPath: program, installDir: path.dirname(program) };
	}
	const found = findOnPath(spec.command);
	if (!found) {
		throw new Error(`${adapter.displayName} needs the "${spec.command}" command, which was not found on your PATH. Install it and try again.`);
	}
	return { entryPath: found, installDir: '' };
}
