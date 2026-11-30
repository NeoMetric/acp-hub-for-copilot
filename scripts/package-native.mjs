/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Packages the native VSIX: the Marketplace manifest with package.native.json laid over it.
// The manifest is put back, byte for byte, whatever happens.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MANIFEST = 'package.json';
const OVERLAY = 'package.native.json';
/** Lists that are added to, not replaced, by the overlay. */
const CONCATENATED = ['contributes.languageModelChatProviders'];

function isObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeInto(base, overlay, at) {
	const merged = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		const here = at ? `${at}.${key}` : key;
		if (isObject(value) && isObject(base[key])) {
			merged[key] = mergeInto(base[key], value, here);
		} else if (Array.isArray(value) && Array.isArray(base[key]) && CONCATENATED.includes(here)) {
			merged[key] = [...base[key], ...value];
		} else {
			merged[key] = value;
		}
	}
	return merged;
}

/** The manifest of the native build: `overlay` laid over `base`. */
export function mergeNative(base, overlay) {
	return mergeInto(base, overlay, '');
}

function main() {
	const original = readFileSync(MANIFEST);
	const manifest = JSON.parse(original.toString('utf8'));
	const overlay = JSON.parse(readFileSync(OVERLAY, 'utf8'));
	let status;
	const interrupted = () => {
		writeFileSync(MANIFEST, original);
		process.exit(130);
	};
	process.on('SIGINT', interrupted);
	process.on('SIGTERM', interrupted);
	try {
		writeFileSync(MANIFEST, `${JSON.stringify(mergeNative(manifest, overlay), undefined, '\t')}\n`);
		const out = `acp-hub-for-copilot-native-${manifest.version}.vsix`;
		const result = spawnSync('npx', ['vsce', 'package', '--out', out], { stdio: 'inherit', shell: true });
		status = result.status ?? 1;
	} finally {
		writeFileSync(MANIFEST, original);
	}
	process.exit(status);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main();
}
