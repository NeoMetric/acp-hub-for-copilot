import type { ProviderAdapter, ProviderTypeEntry } from '../../core/provider';

export const openCodeGoBehaviour: Omit<ProviderAdapter, keyof ProviderTypeEntry> = {
	listModels: async () => [],
};
