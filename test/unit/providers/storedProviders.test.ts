import { describe, expect, it } from 'vitest';
import { storedProviders } from '../../../src/hosts/vscode/storedProviders';
import type { ConfigReader } from '../../../src/core/settings';

const configOf = (values: Record<string, unknown>): ConfigReader => ({ get: <T>(name: string) => values[name] as T | undefined });

describe('storedProviders', () => {
	it('reads the new key and ignores the old one', () => {
		const stored = storedProviders(configOf({
			providerAccounts: [{ id: 'openrouter-a1b2c3', type: 'openrouter', label: 'Side', prefix: 'openrouter-side', aliases: [] }],
			providers: [{ id: 'opencode', type: 'opencode-go', label: 'Default' }],
		}));
		expect(stored).toEqual([{ id: 'openrouter-a1b2c3', vendor: 'OpenRouter · Side' }]);
	});
});
