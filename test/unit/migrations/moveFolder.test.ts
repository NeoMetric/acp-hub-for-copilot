import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeFolder, moveFolder } from '../../../migrations/shared/moveFolder';

// The module under test reaches fs through its own import, so the fs methods are swapped by mocking the module.
const failing = vi.hoisted(() => ({ rename: false, remove: false }));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	const fail = (code: string) => Object.assign(new Error(code), { code });
	return {
		...actual,
		renameSync: vi.fn((from: string, to: string) => {
			if (failing.rename) {
				throw fail('EPERM');
			}
			actual.renameSync(from, to);
		}),
		rmSync: vi.fn((target: string, options?: fs.RmOptions) => {
			if (failing.remove) {
				throw fail('EBUSY');
			}
			actual.rmSync(target, options);
		}),
	};
});

describe('moveFolder', () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'move-folder-'));
	});

	afterEach(() => {
		failing.rename = false;
		failing.remove = false;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function seed(root: string, files: Record<string, string>): void {
		for (const [name, content] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), content);
		}
	}

	it('moves a folder and creates the missing parents of the target', () => {
		seed(path.join(dir, 'from'), { 'a.txt': 'a', 'sub/b.txt': 'b' });

		moveFolder(path.join(dir, 'from'), path.join(dir, 'deep', 'to'));

		expect(fs.existsSync(path.join(dir, 'from'))).toBe(false);
		expect(fs.readFileSync(path.join(dir, 'deep', 'to', 'sub', 'b.txt'), 'utf8')).toBe('b');
	});

	it('falls back to copying when a rename fails', () => {
		seed(path.join(dir, 'from'), { 'a.txt': 'a', 'sub/b.txt': 'b' });
		failing.rename = true;

		expect(() => moveFolder(path.join(dir, 'from'), path.join(dir, 'to'))).not.toThrow();

		expect(fs.renameSync).toHaveBeenCalled();
		expect(fs.readFileSync(path.join(dir, 'to', 'a.txt'), 'utf8')).toBe('a');
		expect(fs.readFileSync(path.join(dir, 'to', 'sub', 'b.txt'), 'utf8')).toBe('b');
	});

	it('keeps the copy when the source cannot be removed', () => {
		seed(path.join(dir, 'from'), { 'a.txt': 'a' });
		failing.rename = true;
		failing.remove = true;

		expect(() => moveFolder(path.join(dir, 'from'), path.join(dir, 'to'))).not.toThrow();

		expect(fs.readFileSync(path.join(dir, 'to', 'a.txt'), 'utf8')).toBe('a');
	});
});

describe('mergeFolder', () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-folder-'));
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('moves children in and keeps a taken name as .old, then .old2', () => {
		fs.mkdirSync(path.join(dir, 'from'));
		fs.mkdirSync(path.join(dir, 'to'));
		fs.writeFileSync(path.join(dir, 'from', 'a.log'), 'new');
		fs.writeFileSync(path.join(dir, 'from', 'b.log'), 'b');
		fs.writeFileSync(path.join(dir, 'to', 'a.log'), 'kept');
		fs.writeFileSync(path.join(dir, 'to', 'a.log.old'), 'older');

		mergeFolder(path.join(dir, 'from'), path.join(dir, 'to'));

		expect(fs.readFileSync(path.join(dir, 'to', 'a.log'), 'utf8')).toBe('kept');
		expect(fs.readFileSync(path.join(dir, 'to', 'a.log.old'), 'utf8')).toBe('older');
		expect(fs.readFileSync(path.join(dir, 'to', 'a.log.old2'), 'utf8')).toBe('new');
		expect(fs.readFileSync(path.join(dir, 'to', 'b.log'), 'utf8')).toBe('b');
		expect(fs.existsSync(path.join(dir, 'from', 'a.log'))).toBe(false);
	});

	it('creates the target when it does not exist', () => {
		fs.mkdirSync(path.join(dir, 'from'));
		fs.writeFileSync(path.join(dir, 'from', 'a.log'), 'a');

		mergeFolder(path.join(dir, 'from'), path.join(dir, 'to'));

		expect(fs.readFileSync(path.join(dir, 'to', 'a.log'), 'utf8')).toBe('a');
	});
});
