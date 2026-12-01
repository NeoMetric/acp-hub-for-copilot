import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allowedAdapterCoreImports } from './support/boundaries';

function adapters(): string[] {
	return readdirSync('src/adapters').filter(name => name.endsWith('.ts')).map(name => join('src/adapters', name));
}

function tsFilesIn(dir: string): string[] {
	return readdirSync(dir).filter(name => name.endsWith('.ts')).map(name => join(dir, name));
}

function providerAdapters(): string[] {
	return tsFilesIn('src/adapters/providers');
}

describe('adapter boundaries', () => {
	it('adapters import core only through the declared surface', () => {
		for (const file of adapters()) {
			const text = readFileSync(file, 'utf8');
			for (const match of text.matchAll(/from '\.\.\/core\/([^']+)'/g)) {
				const module = match[1].replace(/\.ts$/, '');
				expect(allowedAdapterCoreImports, `${file} imports core/${module}`).toContain(module);
			}
		}
	});

	it('provider adapters import core only through the declared surface', () => {
		const files = providerAdapters();
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const text = readFileSync(file, 'utf8');
			for (const match of text.matchAll(/from '\.\.\/\.\.\/core\/([^']+)'/g)) {
				const module = match[1].replace(/\.ts$/, '');
				expect(allowedAdapterCoreImports, `${file} imports core/${module}`).toContain(module);
			}
			expect(text, `${file} reaches outside the adapter surface`).not.toMatch(/from '\.\.\/\.\.\/(?!core\/)[^']+'/);
		}
	});

	it('provider adapters do not import vscode', () => {
		for (const file of providerAdapters()) {
			expect(readFileSync(file, 'utf8')).not.toMatch(/from 'vscode'/);
		}
	});

	it('adapters do not import vscode', () => {
		for (const file of adapters()) {
			expect(readFileSync(file, 'utf8')).not.toMatch(/from 'vscode'/);
		}
	});

	it('ahp host files never name a client', () => {
		const files = tsFilesIn('src/hosts/ahp');
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			expect(readFileSync(file, 'utf8'), `${file} names a client`).not.toMatch(/vscode|copilot/i);
		}
	});
});
