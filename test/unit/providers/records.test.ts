import { describe, expect, it } from 'vitest';
import type { ConfigReader } from '../../../src/core/settings';
import { copyProvidersForward, providerIdOf, readProviders, validateBaseUrl, validateHeader, validateHeaders, validateProviderLabel } from '../../../src/core/providerRecords';

function configOf(values: Record<string, unknown>): ConfigReader {
	return { get: <T>(name: string) => values[name] as T | undefined };
}

describe('provider records', () => {
	it('builds the id from prefix and slug', () => {
		expect(providerIdOf('opencode', '  My  Work-- Key ')).toBe('opencode-my-work-key');
	});

	it('round-trips a default account alongside existing labelled records without renaming them', () => {
		const stored = [
			{ id: 'opencode', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [] },
			{ id: 'opencode-work', type: 'opencode-go', label: 'Work', prefix: 'opencode-work', aliases: [], baseUrl: 'https://work.test/v1' },
		];
		const warnings: string[] = [];
		expect(readProviders(configOf({ providerAccounts: stored }), message => warnings.push(message))).toEqual(stored);
		expect(warnings).toEqual([]);
	});

	it('refuses bad labels and taken ids', () => {
		expect(validateProviderLabel('', new Set(), 'opencode')).toMatch(/1 to 20/);
		expect(validateProviderLabel('a'.repeat(21), new Set(), 'opencode')).toMatch(/1 to 20/);
		expect(validateProviderLabel('wörk', new Set(), 'opencode')).toMatch(/letters, digits/);
		expect(validateProviderLabel('- -', new Set(), 'opencode')).toMatch(/letters, digits/);
		for (const label of ['-a', 'a-', 'a -']) {
			expect(validateProviderLabel(label, new Set(), 'opencode')).toMatch(/start or end with a hyphen/);
		}
		expect(validateProviderLabel('Work', new Set(['opencode-work']), 'opencode')).toMatch(/already/);
		expect(validateProviderLabel('Work', new Set(['claude', 'claude-work']), 'opencode')).toBeUndefined();
	});

	it('refuses reserved, CR/LF and malformed headers', () => {
		expect(validateHeaders({ AUTHORIZATION: 'x' })).toMatch(/reserved/);
		expect(validateHeaders({ 'X-A': 'a\r\nb' })).toMatch(/line break/);
		expect(validateHeaders({ 'bad name': 'v' })).toMatch(/name/);
		expect(validateHeaders({ 'X-Org': 'acme' })).toBeUndefined();
	});

	it('checks a single header pair', () => {
		expect(validateHeader('Host', 'x')).toMatch(/reserved/);
		expect(validateHeader('X-Org', 'acme')).toBeUndefined();
	});

	it('accepts only http and https base urls', () => {
		expect(validateBaseUrl('https://example.com/v1')).toBeUndefined();
		expect(validateBaseUrl('http://localhost:8080')).toBeUndefined();
		expect(validateBaseUrl('ftp://example.com')).toBeDefined();
		expect(validateBaseUrl('not a url')).toBeDefined();
	});

	it('reads records defensively', () => {
		const warns: string[] = [];
		const records = readProviders(configOf({
			providers: [
				{ id: 'opencode-work', type: 'opencode-go', label: 'work' },
				{ id: 'opencode-work', type: 'opencode-go', label: 'work' },
				{ id: 'openrouter-x', type: 'opencode-go', label: 'x' },
				{ id: 'zz-a', type: 'nope', label: 'a' },
				'junk',
			],
		}), m => warns.push(m));
		expect(records.map(r => r.id)).toEqual(['opencode-work']);
		expect(warns).toHaveLength(4);
	});

	it('drops stored headers that fail validation, keeping the record', () => {
		const warns: string[] = [];
		const records = readProviders(configOf({
			providers: [{ id: 'opencode-work', type: 'opencode-go', label: 'work', headers: { authorization: 'x' } }],
		}), m => warns.push(m));
		expect(records).toHaveLength(1);
		expect(records[0].headers).toBeUndefined();
		expect(warns).toHaveLength(1);
	});

	it('keeps valid headers and base url, and returns nothing without an array', () => {
		const records = readProviders(configOf({
			providers: [{ id: 'openrouter-a', type: 'openrouter', label: 'a', baseUrl: 'https://x.test/v1', headers: { 'X-Org': 'acme' } }],
		}));
		expect(records[0]).toMatchObject({ baseUrl: 'https://x.test/v1', headers: { 'X-Org': 'acme' } });
		expect(readProviders(configOf({}))).toEqual([]);
	});

	describe('the new key', () => {
		const LEGACY = [
			{ id: 'opencode', type: 'opencode-go', label: 'Default', headers: { a: 'b' } },
			{ id: 'opencode-work', type: 'opencode-go', label: 'Work' },
			{ id: 'openrouter', type: 'openrouter', label: 'Main' },
		];
		const MIGRATED = [
			{ id: 'opencode', type: 'opencode-go', label: '', prefix: 'opencode', aliases: [], headers: { a: 'b' } },
			{ id: 'opencode-work', type: 'opencode-go', label: 'Work', prefix: 'opencode-work', aliases: [] },
			{ id: 'openrouter', type: 'openrouter', label: 'Main', prefix: 'openrouter', aliases: [] },
		];

		it('reads the old key the way the migration writes it, before it has run', () => {
			expect(readProviders(configOf({ providers: LEGACY }))).toEqual(MIGRATED);
		});

		it('copies forward to the new key only, and never writes the old one', async () => {
			const writes: Array<[string, unknown]> = [];
			await copyProvidersForward({ config: configOf({ providers: LEGACY }), write: async (key, value) => { writes.push([key, value]); } });
			expect(writes).toEqual([['providerAccounts', MIGRATED]]);
		});

		it('does not copy when the new key is set or there is nothing to copy', async () => {
			const writes: unknown[] = [];
			const write = async (key: string): Promise<void> => { writes.push(key); };
			await copyProvidersForward({ config: configOf({ providers: LEGACY, providerAccounts: [] }), write });
			await copyProvidersForward({ config: configOf({}), write });
			expect(writes).toEqual([]);
		});

		it('reads the new key and ignores the old one', () => {
			const records = readProviders(configOf({ providerAccounts: [MIGRATED[2]], providers: LEGACY }));
			expect(records.map(record => record.id)).toEqual(['openrouter']);
		});

		it('does not tie the id to the label, or the prefix to the type', () => {
			const warns: string[] = [];
			const records = readProviders(configOf({
				providerAccounts: [
					{ id: 'opencode-x1y2z3', type: 'opencode-go', label: 'Work', prefix: 'opencode-work', aliases: ['opencode-old'] },
					{ id: 'openrouter-a1b2c3', type: 'openrouter', label: 'Main', prefix: 'ocg', aliases: [] },
				],
			}), m => warns.push(m));
			expect(records.map(record => [record.id, record.prefix])).toEqual([['opencode-x1y2z3', 'opencode-work'], ['openrouter-a1b2c3', 'ocg']]);
			expect(records[0].aliases).toEqual(['opencode-old']);
			expect(warns).toEqual([]);
		});

		it('drops a record with a bad prefix, with a warning', () => {
			const warns: string[] = [];
			const records = readProviders(configOf({
				providerAccounts: [{ id: 'opencode-x1y2z3', type: 'opencode-go', label: 'Work', prefix: 'Bad/One', aliases: [] }],
			}), m => warns.push(m));
			expect(records).toEqual([]);
			expect(warns).toHaveLength(1);
		});
	});
});
