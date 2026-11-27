import { describe, expect, it } from 'vitest';
import type { ConfigReader } from '../../../src/core/settings';
import { providerIdOf, readProviders, validateBaseUrl, validateHeader, validateHeaders, validateProviderLabel } from '../../../src/core/providerRecords';

function configOf(values: Record<string, unknown>): ConfigReader {
	return { get: <T>(name: string) => values[name] as T | undefined };
}

describe('provider records', () => {
	it('builds the id from prefix and slug', () => {
		expect(providerIdOf('opencode', '  My  Work-- Key ')).toBe('opencode-my-work-key');
	});

	it('round-trips a default account alongside existing labelled records without renaming them', () => {
		const stored = [
			{ id: 'opencode', type: 'opencode-go', label: '' },
			{ id: 'opencode-work', type: 'opencode-go', label: 'Work', baseUrl: 'https://work.test/v1' },
		];
		const warnings: string[] = [];
		expect(readProviders(configOf({ providers: stored }), message => warnings.push(message))).toEqual(stored);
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
});
