import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { googleAdapter } from '../../../src/adapters/google';
import { nativeAdapterOf } from '../../../src/adapters/native';
import { installGoogleSkills, pluginSkillsFolderOf } from '../../../src/adapters/native/googleSkills';
import type { LaunchContext } from '../../../src/core/adapter';
import { NativeClient } from '../../../src/engine/agentRuns/nativeClient';
import { MOCK_AGENT, mockAdapter } from '../engine/serverHarness';

let root: string;
const clients: NativeClient[] = [];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-google-skills-'));
});

afterEach(() => {
	for (const client of clients.splice(0)) {
		client.dispose();
	}
	fs.rmSync(root, { recursive: true, force: true });
});

/** A plugin as the hub copies it from a client: a manifest and its skills. */
function plugin(name: string, skills: readonly string[], folderName = name): string {
	const folder = path.join(root, 'copies', folderName);
	fs.mkdirSync(path.join(folder, '.claude-plugin'), { recursive: true });
	fs.writeFileSync(path.join(folder, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
	for (const skill of skills) {
		fs.mkdirSync(path.join(folder, 'skills', skill), { recursive: true });
		fs.writeFileSync(path.join(folder, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: ${skill}\n---\n`);
	}
	return folder;
}

const skill = (folder: string, name: string): string => path.join(folder, '.agents', 'skills', name, 'SKILL.md');
const ctx = (storageDir: string): LaunchContext => ({ entryPath: 'C:/agents/agy/agy.exe', installDir: 'C:/agents/agy', storageDir, settings: {}, workspaceFolder: 'C:/ws' });

describe('Antigravity skills on the agent-host path', () => {
	it('puts the skills of every plugin where the agent finds the skills of a workspace folder, once', () => {
		const folder = path.join(root, 'skills');
		const plugins = [plugin('superpowers', ['brainstorming']), plugin('blueprint', ['wiring-entrypoints'])];
		expect(installGoogleSkills(folder, plugins)).toBe(true);
		expect(fs.existsSync(skill(folder, 'brainstorming'))).toBe(true);
		expect(fs.existsSync(skill(folder, 'wiring-entrypoints'))).toBe(true);
		expect(installGoogleSkills(folder, plugins)).toBe(false);
	});

	it('replaces skills whose copy changed and removes those no longer sent', () => {
		const folder = path.join(root, 'skills');
		installGoogleSkills(folder, [plugin('superpowers', ['old-skill'], 'first'), plugin('blueprint', ['b'])]);
		expect(installGoogleSkills(folder, [plugin('superpowers', ['new-skill'], 'second')])).toBe(true);
		expect(fs.existsSync(skill(folder, 'new-skill'))).toBe(true);
		expect(fs.existsSync(skill(folder, 'old-skill'))).toBe(false);
		expect(fs.existsSync(skill(folder, 'b'))).toBe(false);
	});

	it('adds the folder to the workspace of the agent-host Antigravity only', () => {
		const storage = path.join(root, 'account');
		expect(nativeAdapterOf(googleAdapter).launch(ctx(storage)).args).toContain(`--add-dir=${pluginSkillsFolderOf(storage)}`);
		expect(googleAdapter.launch(ctx(storage)).args.some(argument => argument.startsWith('--add-dir'))).toBe(false);
	});

	it('installs the skills of a session before the agent opens it', async () => {
		const storage = path.join(root, 'account');
		const client = new NativeClient(mockAdapter({ id: 'google' }), { ...ctx(storage), entryPath: MOCK_AGENT, workspaceFolder: root }, { log: () => undefined, storageDir: root, clientVersion: '' });
		clients.push(client);
		await client.createSession({ cwd: root, mcpServers: [], plugins: [plugin('superpowers', ['brainstorming'])] });
		expect(fs.existsSync(skill(pluginSkillsFolderOf(storage), 'brainstorming'))).toBe(true);
	});
});
