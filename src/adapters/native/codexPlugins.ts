import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The marketplace the hub's plugins are installed under. Codex loads a plugin only from its home's
 * plugin cache (`plugins/cache/<marketplace>/<plugin>/<version>`), and only when the session config
 * switches it on; the hub's own marketplace keeps them apart from the account's own plugins.
 */
export const CODEX_PLUGIN_MARKETPLACE = 'acp-hub';

/** The file in an installed plugin that names the copy it was installed from. */
const SOURCE_FILE = '.acp-hub-source';

const cacheOf = (codexHome: string): string => path.join(codexHome, 'plugins', 'cache', CODEX_PLUGIN_MARKETPLACE);

/** The name and version of a plugin copy, from its manifest; a plugin with no version is installed as `local`. */
function manifestOf(folder: string): { name: string; version: string } | undefined {
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(folder, '.claude-plugin', 'plugin.json'), 'utf8')) as { name?: unknown; version?: unknown };
		if (typeof manifest.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.name)) {
			return undefined;
		}
		const version = typeof manifest.version === 'string' && /^[\w.+-]+$/.test(manifest.version) ? manifest.version : 'local';
		return { name: manifest.name, version };
	} catch {
		return undefined;
	}
}

/** Whether a skill's frontmatter keeps the model from invoking it. */
function modelMayNotInvoke(skillFile: string): boolean {
	try {
		const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(skillFile, 'utf8'))?.[1] ?? '';
		return /^disable-model-invocation:\s*true\s*$/m.test(frontmatter);
	} catch {
		return false;
	}
}

/**
 * Removes the skills the model may not invoke from an installed plugin. Codex reads that frontmatter
 * field only when it is the last one, so the hub leaves such skills out, as the other agents hide them.
 */
function dropUninvocableSkills(installed: string): void {
	const skills = path.join(installed, 'skills');
	for (const entry of fs.existsSync(skills) ? fs.readdirSync(skills, { withFileTypes: true }) : []) {
		if (entry.isDirectory() && modelMayNotInvoke(path.join(skills, entry.name, 'SKILL.md'))) {
			fs.rmSync(path.join(skills, entry.name), { recursive: true, force: true });
		}
	}
}

function sourceOf(installed: string): string | undefined {
	try {
		return fs.readFileSync(path.join(installed, SOURCE_FILE), 'utf8');
	} catch {
		return undefined;
	}
}

/**
 * Makes the Codex home's plugin cache hold exactly these plugin copies: one that is new or whose copy
 * changed is installed again, and one no longer given is removed. Returns whether anything changed.
 */
export function installCodexPlugins(codexHome: string, folders: readonly string[]): boolean {
	const cache = cacheOf(codexHome);
	const wanted = new Map<string, { folder: string; version: string }>();
	for (const folder of folders) {
		const manifest = manifestOf(folder);
		if (manifest && !wanted.has(manifest.name)) {
			wanted.set(manifest.name, { folder: path.resolve(folder), version: manifest.version });
		}
	}
	let changed = false;
	for (const entry of fs.existsSync(cache) ? fs.readdirSync(cache, { withFileTypes: true }) : []) {
		if (entry.isDirectory() && !wanted.has(entry.name)) {
			fs.rmSync(path.join(cache, entry.name), { recursive: true, force: true });
			changed = true;
		}
	}
	for (const [name, { folder, version }] of wanted) {
		const target = path.join(cache, name, version);
		if (sourceOf(target) === folder) {
			continue;
		}
		fs.rmSync(path.join(cache, name), { recursive: true, force: true });
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.cpSync(folder, target, { recursive: true });
		dropUninvocableSkills(target);
		fs.writeFileSync(path.join(target, SOURCE_FILE), folder);
		changed = true;
	}
	return changed;
}

/**
 * The session config that switches on every plugin installed in the hub's marketplace. Dotted keys,
 * so the account's own plugins stay on: a whole `plugins` table would replace them.
 */
export function codexPluginSwitches(codexHome: string): Record<string, true> {
	const cache = cacheOf(codexHome);
	const switches: Record<string, true> = {};
	for (const entry of fs.existsSync(cache) ? fs.readdirSync(cache, { withFileTypes: true }) : []) {
		if (entry.isDirectory()) {
			switches[`plugins.${entry.name}@${CODEX_PLUGIN_MARKETPLACE}.enabled`] = true;
		}
	}
	return switches;
}
