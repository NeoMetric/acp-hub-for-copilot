import * as fs from 'node:fs';
import * as path from 'node:path';

/** The file in the folder that names the copy each skill was taken from. */
const SOURCES_FILE = '.acp-hub-sources.json';

/**
 * The folder the agent-host Antigravity of an account is given with `--add-dir`. Antigravity takes no
 * plugin with a session, but it loads the skills in `.agents/skills` of every folder of its workspace,
 * besides the ones of its own home, which stay as they are.
 */
export function pluginSkillsFolderOf(storageDir: string): string {
	return path.join(storageDir, 'ahp', 'plugin-skills');
}

/** Each skill of the plugin copies, by its folder name, from the first plugin that has it. */
function skillsOf(folders: readonly string[]): Record<string, string> {
	const skills: Record<string, string> = {};
	for (const folder of folders) {
		const root = path.join(path.resolve(folder), 'skills');
		const entries = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [];
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.isDirectory() && !(entry.name in skills) && fs.existsSync(path.join(root, entry.name, 'SKILL.md'))) {
				skills[entry.name] = path.join(root, entry.name);
			}
		}
	}
	return skills;
}

/**
 * Makes `folder/.agents/skills` hold exactly the skills of these plugin copies. Returns whether anything
 * changed; the folder is written again only then.
 */
export function installGoogleSkills(folder: string, plugins: readonly string[]): boolean {
	const skills = skillsOf(plugins);
	const sourcesFile = path.join(folder, SOURCES_FILE);
	const wanted = JSON.stringify(skills);
	let current: string | undefined;
	try {
		current = fs.readFileSync(sourcesFile, 'utf8');
	} catch {
		current = undefined;
	}
	if (current === wanted) {
		return false;
	}
	const target = path.join(folder, '.agents', 'skills');
	fs.rmSync(target, { recursive: true, force: true });
	fs.mkdirSync(target, { recursive: true });
	for (const [name, source] of Object.entries(skills)) {
		fs.cpSync(source, path.join(target, name), { recursive: true });
	}
	fs.writeFileSync(sourcesFile, wanted);
	return true;
}
