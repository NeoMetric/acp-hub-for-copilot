import { describe, expect, it } from 'vitest';
import { storedProviders } from '../../../src/hosts/vscode/storedProviders';
import type { ConfigReader } from '../../../src/core/settings';

const configOf = (values: Record<string, unknown>): ConfigReader => ({ get: <T>(name: string) => values[name] as T | undefined });

const LEGACY = [
	{ id: 'opencode', type: 'opencode-go', label: 'Default' },
	{ id: 'opencode-work', type: 'opencode-go', label: 'Work' },
	{ id: 'openrouter', type: 'openrouter', label: 'Main' },
];

describe('storedProviders', () => {
	it('reads the old key as the migration will write it', () => {
		expect(storedProviders(configOf({ providers: LEGACY })).map(provider => provider.vendor))
			.toEqual(['OpenCode Go', 'OpenCode Go · Work', 'OpenRouter · Main']);
	});

	it('reads the new key and ignores the old one', () => {
		const stored = storedProviders(configOf({
			providerAccounts: [{ id: 'openrouter-a1b2c3', type: 'openrouter', label: 'Side', prefix: 'openrouter-side', aliases: [] }],
			providers: LEGACY,
		}));
		expect(stored).toEqual([{ id: 'openrouter-a1b2c3', vendor: 'OpenRouter · Side' }]);
	});
});
