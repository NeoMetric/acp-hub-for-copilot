import { readFileSync } from 'node:fs';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import packageJson from '../../package.json';
import nativeOverlay from '../../package.native.json';

function ignoredPaths(): string[] {
	return readFileSync('.vscodeignore', 'utf8').split(/\r?\n/).map(line => line.trim());
}

/**
 * The esbuild entry object that builds `entry`, taken from the source text:
 * the script starts a build when it is imported, so it cannot be read as a module.
 */
function entryOf(source: string, entry: string): string {
	const at = source.indexOf(entry);
	expect(at, `esbuild.js should name ${entry}`).toBeGreaterThanOrEqual(0);
	return source.slice(source.lastIndexOf('{', at), source.indexOf('}', at) + 1);
}

function outfileOf(entry: string): string {
	const match = /outfile:\s*(['"])([^'"]+)\1/.exec(entry);
	expect(match, `the entry should name an outfile: ${entry}`).not.toBeNull();
	return match![2];
}

describe('packaging', () => {
	it('builds the server beside the extension bundle, into dist', () => {
		const outfile = outfileOf(entryOf(readFileSync('esbuild.js', 'utf8'), 'src/main/server.ts'));
		expect(outfile).toBe('dist/server.js');
	});

	it('ships the server bundle, the page and the adapter manifests in the VSIX', () => {
		const ignored = ignoredPaths();
		// The server is no longer a program of its own that only a developer runs: every
		// window starts it, so it travels with the extension.
		for (const path of ['server-dist/**', 'dist/**', 'dist/server.js', 'dist/sidebar.js', 'media/**', 'media/sidebar.css', 'adapters/**', '**/*.js']) {
			expect(ignored, `${path} must not be ignored: the VSIX has to contain it`).not.toContain(path);
		}
	});

	it('excludes the sources, so the HTTP host ships only as a bundle', () => {
		const ignored = ignoredPaths();
		expect(ignored).toContain('src/**');
		expect(ignored).toContain('**/*.ts');
		expect(ignored).toContain('test/**');
	});

	it('keeps the development tree and the adapter dependencies out of the VSIX', () => {
		const ignored = ignoredPaths();
		// The superpowers process keeps its ledgers in the working copy; none of it is the extension.
		expect(ignored).toContain('.superpowers/**');
		// The adapter manifests ship, the dependencies an adapter installed never do.
		expect(ignored).toContain('adapters/**/node_modules/**');
		expect(ignored, 'adapters/** must keep shipping: the VSIX carries the adapter manifests').not.toContain('adapters/**');
	});

	it('builds the page once, into the bundle the sidebar and the server both load', () => {
		const outfile = outfileOf(entryOf(readFileSync('esbuild.js', 'utf8'), 'src/ui/main.ts'));
		expect(outfile).toBe('dist/sidebar.js');
	});

	it('keeps the extension as the manifest entry point', () => {
		expect(packageJson.main).toBe('./dist/extension.js');
	});

	it('runs the server the VSIX ships with npm run server', () => {
		expect(packageJson.scripts.server).toBe('node dist/server.js');
	});
});

/** What esbuild would bundle for an entry, without writing it. */
async function bundleOf(entry: string): Promise<{ inputs: string[]; text: string }> {
	const result = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		platform: 'node',
		format: 'cjs',
		external: ['vscode'],
		write: false,
		metafile: true,
		logLevel: 'silent',
		define: { __ACP_HUB_VERSION__: '"test"' },
	});
	return { inputs: Object.keys(result.metafile.inputs), text: result.outputFiles[0].text };
}

describe('the native build', () => {
	it('keeps every Agent Runs view module out of the Marketplace bundle', async () => {
		const { inputs, text } = await bundleOf('src/extension.ts');

		expect(inputs.filter(input => input.includes('agentRuns') || input.includes('extension.native'))).toEqual([]);
		expect(text).not.toContain('createChatSessionItemController');
	}, 60_000);

	it('bundles the Agent Runs view into the native entry', async () => {
		const { inputs, text } = await bundleOf('src/extension.native.ts');

		expect(inputs.some(input => input.replace(/\\/g, '/').endsWith('src/hosts/vscode/agentRuns/register.ts'))).toBe(true);
		expect(text).toContain('createChatSessionItemController');
	}, 60_000);

	it('merges the overlay over the manifest, keeping its identity', async () => {
		const { mergeNative } = await import('../../scripts/package-native.mjs');
		const merged = mergeNative(packageJson, nativeOverlay) as typeof packageJson & { enabledApiProposals: string[] };

		expect(merged).toMatchObject({ name: packageJson.name, publisher: packageJson.publisher, version: packageJson.version, main: packageJson.main });
		expect(merged.enabledApiProposals).toEqual(['chatSessionsProvider', 'chatParticipantAdditions', 'chatParticipantPrivate', 'chatProvider', 'remoteAgentHost']);
		expect(merged.engines.vscode).toBe('^1.148.0');
		expect(merged.scripts['vscode:prepublish']).toBe('npm run compile:native');
		const vendors = merged.contributes.languageModelChatProviders.map(provider => provider.vendor);
		expect(vendors).toEqual([...packageJson.contributes.languageModelChatProviders.map(provider => provider.vendor), 'acp-hub-runs']);
		expect(merged.contributes).toHaveProperty('chatSessions');
		expect(merged.contributes.commands).toEqual(packageJson.contributes.commands);
	});

	it('leaves the Marketplace manifest without proposals or a session type', () => {
		expect(packageJson).not.toHaveProperty('enabledApiProposals');
		expect(packageJson.contributes).not.toHaveProperty('chatSessions');
		expect(packageJson.engines.vscode).toBe('^1.105.0');
	});
});