/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');

const ahpFolders = ['src/hosts/ahp', 'src/engine/agentRuns', 'src/adapters/native'];
const chatFiles = ['src/engine/chat', 'src/hosts/http/server.ts', 'src/hosts/http/providerRoute.ts'];

function tsFilesUnder(entry: string): string[] {
	const full = path.join(root, entry);
	if (!fs.existsSync(full)) {
		return [];
	}
	if (fs.statSync(full).isFile()) {
		return [entry];
	}
	return fs.readdirSync(full, { withFileTypes: true }).flatMap((child) => {
		const rel = `${entry}/${child.name}`;
		if (child.isDirectory()) {
			return tsFilesUnder(rel);
		}
		return child.name.endsWith('.ts') ? [rel] : [];
	});
}

/** Repo-relative paths (without extension) of every relative import and re-export in a file. */
function importsOf(file: string): string[] {
	const text = fs.readFileSync(path.join(root, file), 'utf8');
	const targets: string[] = [];
	for (const match of text.matchAll(/\bfrom\s+'(\.[^']*)'/g)) {
		const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
		targets.push(resolved.replace(/\.ts$/, '').replace(/\/index$/, ''));
	}
	return targets;
}

// The one place the shared listener mounts `/ahp`.
const allowed = [
	{ file: 'src/hosts/http/server.ts', target: 'src/hosts/ahp/endpoint' },
	{ file: 'src/hosts/http/server.ts', target: 'src/hosts/ahp/host' },
];

function offenders(from: string[], forbidden: (target: string) => boolean): string[] {
	return from
		.flatMap(tsFilesUnder)
		.flatMap((file) =>
			importsOf(file)
				.filter(forbidden)
				.filter((target) => !allowed.some((ok) => ok.file === file && ok.target === target))
				.map((target) => `${file} imports ${target}`),
		);
}

const inFolder = (folder: string) => (target: string) => target === folder || target.startsWith(`${folder}/`);

describe('the chat-completions and AHP paths stay apart', () => {
	it('finds files on both sides', () => {
		expect(ahpFolders.flatMap(tsFilesUnder).length).toBeGreaterThan(0);
		expect(chatFiles.flatMap(tsFilesUnder).length).toBeGreaterThan(0);
	});

	it('AHP code imports nothing from the chat engine or the chat server', () => {
		const forbidden = (target: string) => inFolder('src/engine/chat')(target) || target === 'src/hosts/http/server';
		expect(offenders(ahpFolders, forbidden)).toEqual([]);
	});

	it('chat-completions code imports nothing from the AHP folders', () => {
		const forbidden = (target: string) => ahpFolders.some((folder) => inFolder(folder)(target));
		expect(offenders(chatFiles, forbidden)).toEqual([]);
	});

	it('AHP code names no client', () => {
		const named = ahpFolders.flatMap(tsFilesUnder).filter((file) => {
			const text = fs.readFileSync(path.join(root, file), 'utf8').split('@microsoft/agent-host-protocol').join('');
			return /vscode|copilot/i.test(text);
		});
		expect(named).toEqual([]);
	});
});
