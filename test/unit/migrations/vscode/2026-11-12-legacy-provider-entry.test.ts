import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import migration from '../../../../migrations/vscode/2026-11-12-legacy-provider-entry';
import { fakeVscode } from './fakeContext';

const folders: string[] = [];

function tempFile(content?: string): string {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hub-legacy-'));
	folders.push(folder);
	const file = path.join(folder, 'providers.json');
	if (content !== undefined) {
		fs.writeFileSync(file, content);
	}
	return file;
}

afterEach(() => {
	for (const folder of folders.splice(0)) {
		fs.rmSync(folder, { recursive: true, force: true });
	}
});

describe('2026-11-12-legacy-provider-entry', () => {
	it('removes the acp-hub provider and its models, and keeps every other entry', async () => {
		const file = tempFile(JSON.stringify({
			providers: [{ name: 'mine', type: 'openai', baseUrl: 'http://x' }, { name: 'acp-hub', type: 'openai', baseUrl: 'http://old' }],
			models: [{ id: 'keep', provider: 'mine', wireModel: 'k' }, { id: 'legacy', provider: 'acp-hub', wireModel: 'l' }],
			other: 1,
		}));

		await migration.up(fakeVscode({ copilotProvidersFile: file }).vscodeContext);

		const text = fs.readFileSync(file, 'utf8');
		expect(JSON.parse(text)).toEqual({
			providers: [{ name: 'mine', type: 'openai', baseUrl: 'http://x' }],
			models: [{ id: 'keep', provider: 'mine', wireModel: 'k' }],
			other: 1,
		});
		// The file is written the way applyNames writes it.
		expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
	});

	it('writes nothing when there is no acp-hub entry, and when the file is missing', async () => {
		const original = JSON.stringify({ providers: [{ name: 'mine' }], models: [] });
		const file = tempFile(original);

		await migration.up(fakeVscode({ copilotProvidersFile: file }).vscodeContext);
		const missing = tempFile();
		await migration.up(fakeVscode({ copilotProvidersFile: missing }).vscodeContext);

		expect(fs.readFileSync(file, 'utf8')).toBe(original);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it('is a no-op the second time', async () => {
		const file = tempFile(JSON.stringify({ providers: [{ name: 'acp-hub' }], models: [] }));
		const context = fakeVscode({ copilotProvidersFile: file }).vscodeContext;
		await migration.up(context);
		const first = fs.readFileSync(file, 'utf8');
		const stamp = fs.statSync(file).mtimeMs;

		await migration.up(context);

		expect(fs.readFileSync(file, 'utf8')).toBe(first);
		expect(fs.statSync(file).mtimeMs).toBe(stamp);
	});

	it('warns about a file that is not JSON and leaves it byte for byte as it was', async () => {
		const file = tempFile('not json');
		const fake = fakeVscode({ copilotProvidersFile: file });

		await expect(migration.up(fake.vscodeContext)).resolves.toBeUndefined();

		const warnings = fake.logs.filter(entry => entry.level === 'warn');
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain(file);
		expect(fs.readFileSync(file, 'utf8')).toBe('not json');
	});
});
