import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { SERVER_MIGRATIONS } from '../../../migrations/server';
import { STORE_MIGRATIONS } from '../../../migrations/store';
import { VSCODE_MIGRATIONS } from '../../../migrations/vscode';

const SCOPES = {
	store: STORE_MIGRATIONS,
	server: SERVER_MIGRATIONS,
	vscode: VSCODE_MIGRATIONS,
};
const ROOT = path.resolve(__dirname, '../../../migrations');

describe('migration indexes', () => {
	for (const [scope, migrations] of Object.entries(SCOPES)) {
		describe(scope, () => {
			const ids = migrations.map((migration) => migration.id);

			it('lists ids in sorted order', () => {
				expect(ids).toEqual([...ids].sort());
			});

			it('uses the YYYY-MM-DD-slug id format', () => {
				for (const id of ids) {
					expect(id).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/);
				}
			});

			it('has a file named after each id', () => {
				for (const id of ids) {
					expect(fs.existsSync(path.join(ROOT, scope, `${id}.ts`)), id).toBe(true);
				}
			});
		});
	}

	it('keeps ids unique across all scopes', () => {
		const ids = Object.values(SCOPES).flatMap((migrations) => migrations.map((migration) => migration.id));
		expect(new Set(ids).size).toBe(ids.length);
	});
});
