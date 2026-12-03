import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexAdapter } from '../../../src/adapters/codex';
import { ensureCodexHome } from '../../../src/adapters/codexHome';
import { nativeAdapterOf } from '../../../src/adapters/native';
import { installCodexPlugins } from '../../../src/adapters/native/codexPlugins';
import { NativeClient } from '../../../src/engine/agentRuns/nativeClient';
import { MOCK_AGENT, mockAdapter } from '../engine/serverHarness';

let root: string;
const clients: NativeClient[] = [];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'acphub-codex-plugins-'));
});

afterEach(() => {
	for (const client of clients.splice(0)) {
		client.dispose();
	}
	fs.rmSync(root, { recursive: true, force: true });
});

/** A plugin as the hub copies it from a client: a manifest and its skills. */
function plugin(name: string, version: string | undefined, skills: readonly string[], folderName = name): string {
	const folder = path.join(root, 'copies', folderName);
	fs.mkdirSync(path.join(folder, '.claude-plugin'), { recursive: true });
	fs.writeFileSync(path.join(folder, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, ...(version === undefined ? {} : { version }) }));
	for (const skill of skills) {
		fs.mkdirSync(path.join(folder, 'skills', skill), { recursive: true });
		fs.writeFileSync(path.join(folder, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: ${skill}\n---\n`);
	}
	return folder;
}

const installed = (home: string, ...parts: string[]): string => path.join(home, 'plugins', 'cache', 'acp-hub', ...parts);

function clientFor(storageDir: string): NativeClient {
	const client = new NativeClient(mockAdapter({ id: 'codex' }), { entryPath: MOCK_AGENT, installDir: '', storageDir, workspaceFolder: root, settings: {} }, { log: () => undefined, storageDir: root, clientVersion: '' });
	clients.push(client);
	return client;
}

describe('Codex plugins on the agent-host path', () => {
	it('installs each plugin in the plugin cache of the Codex home, once', () => {
		const home = path.join(root, 'home');
		const folders = [plugin('superpowers', '7.0.1', ['brainstorming']), plugin('blueprint', undefined, ['wiring-entrypoints'])];
		expect(installCodexPlugins(home, folders)).toBe(true);
		expect(fs.existsSync(installed(home, 'superpowers', '7.0.1', 'skills', 'brainstorming', 'SKILL.md'))).toBe(true);
		expect(fs.existsSync(installed(home, 'blueprint', 'local', 'skills', 'wiring-entrypoints', 'SKILL.md'))).toBe(true);
		expect(installCodexPlugins(home, folders)).toBe(false);
	});

	it('replaces a plugin whose copy changed and removes one no longer sent', () => {
		const home = path.join(root, 'home');
		installCodexPlugins(home, [plugin('superpowers', '7.0.1', ['old-skill'], 'first'), plugin('blueprint', '1.0.0', ['b'])]);
		expect(installCodexPlugins(home, [plugin('superpowers', '7.0.1', ['new-skill'], 'second')])).toBe(true);
		expect(fs.existsSync(installed(home, 'superpowers', '7.0.1', 'skills', 'new-skill', 'SKILL.md'))).toBe(true);
		expect(fs.existsSync(installed(home, 'superpowers', '7.0.1', 'skills', 'old-skill'))).toBe(false);
		expect(fs.existsSync(installed(home, 'blueprint'))).toBe(false);
	});

	it('leaves out a skill the model may not invoke, wherever its frontmatter says so', () => {
		const home = path.join(root, 'home');
		const folder = plugin('standalone', undefined, ['modelled']);
		for (const [name, frontmatter] of [
			['first', 'disable-model-invocation: true\nname: first\ndescription: d'],
			['folded', 'name: folded\ndescription: >\n  long\n  text\ndisable-model-invocation: true'],
			['last', 'name: last\ndescription: d\ndisable-model-invocation: true'],
		]) {
			fs.mkdirSync(path.join(folder, 'skills', name), { recursive: true });
			fs.writeFileSync(path.join(folder, 'skills', name, 'SKILL.md'), `---\n${frontmatter}\n---\nBody.\n`);
		}
		installCodexPlugins(home, [folder]);
		expect(fs.readdirSync(installed(home, 'standalone', 'local', 'skills'))).toEqual(['modelled']);
	});

	it('switches on the installed plugins for the agent-host Codex and never for chat completions', () => {
		const home = ensureCodexHome(path.join(root, 'account'));
		installCodexPlugins(home, [plugin('superpowers', '7.0.1', ['brainstorming'])]);
		const env = { CODEX_HOME: home, CODEX_CONFIG: '{"plugins.own@market.enabled":true}' };
		const native = JSON.parse(nativeAdapterOf(codexAdapter).mergeConfig!({}, env).CODEX_CONFIG) as Record<string, unknown>;
		expect(native['plugins.superpowers@acp-hub.enabled']).toBe(true);
		expect(native['plugins.own@market.enabled']).toBe(true);
		expect(codexAdapter.mergeConfig!({}, env).CODEX_CONFIG).not.toContain('acp-hub');
	});

	it('installs the plugins of a session before the agent opens it', async () => {
		const storage = path.join(root, 'account');
		await clientFor(storage).createSession({ cwd: root, mcpServers: [], plugins: [plugin('superpowers', '7.0.1', ['brainstorming'])] });
		expect(fs.existsSync(installed(path.join(storage, 'codex-home'), 'superpowers', '7.0.1', 'skills', 'brainstorming', 'SKILL.md'))).toBe(true);
	});

	it('stops a running idle agent when the plugins changed, so its next start switches them on', async () => {
		const client = clientFor(path.join(root, 'account'));
		await client.createSession({ cwd: root, mcpServers: [], plugins: [plugin('superpowers', '7.0.1', ['a'], 'first')] });
		const changes: string[] = [];
		client.onDidChange(change => { changes.push(change); });
		await client.createSession({ cwd: root, mcpServers: [], plugins: [plugin('superpowers', '7.0.1', ['a'], 'first')] });
		expect(changes).toEqual([]);
		await client.createSession({ cwd: root, mcpServers: [], plugins: [plugin('superpowers', '7.0.1', ['b'], 'second')] });
		expect(changes).toEqual(['idle']);
		expect(client.isRunning).toBe(true);
	});
});
