to /*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const esbuild = require("esbuild");
const { version } = require("./package.json");

const watch = process.argv.includes("--watch");
const tests = process.argv.includes("--tests");
// The native build bundles the entry that also registers the ACP Hub session type.
const native = process.argv.includes("--native");

/** @type {import('esbuild').BuildOptions} */
const shared = {
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node20",
	external: ["vscode"],
	sourcemap: true,
	logLevel: "info",
	// The bundle names the version it was built from, so `/health` can report it.
	define: { __ACP_HUB_VERSION__: JSON.stringify(version) }
};

/** @type {import('esbuild').BuildOptions[]} */
const builds = tests
	? [{
		...shared,
		// The smoke tests run inside the extension host, next to the bundled extension.
		entryPoints: ["test/smoke/extension.test.ts"],
		outfile: "out/test/extension.test.js",
		external: ["vscode", "mocha"]
	}]
	: [{
		...shared,
		entryPoints: [native ? "src/extension.native.ts" : "src/extension.ts"],
		outfile: "dist/extension.js",
		minify: !watch
	}, {
		// VS Code runs this once after the extension is uninstalled.
		...shared,
		entryPoints: ["src/uninstall.ts"],
		outfile: "dist/uninstall.js",
		minify: !watch
	}, {
		// The control page: VS Code loads this into the sidebar's webview, and the
		// HTTP host serves the same file to a browser.
		...shared,
		platform: "browser",
		format: "iife",
		target: "es2022",
		external: [],
		entryPoints: ["src/ui/main.ts"],
		outfile: "dist/sidebar.js",
		minify: !watch
	}, {
		// The server every window starts or attaches to; it ships beside the
		// extension bundle, not inside it, and dies with the window that started it.
		...shared,
		entryPoints: ["src/main/server.ts"],
		// ws loads these native speedups only when they are installed.
		external: ["vscode", "bufferutil", "utf-8-validate"],
		outfile: "dist/server.js",
		minify: !watch
	}];

async function main() {
	for (const options of builds) {
		if (watch) {
			const context = await esbuild.context(options);
			await context.watch();
		} else {
			await esbuild.build(options);
		}
	}
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
