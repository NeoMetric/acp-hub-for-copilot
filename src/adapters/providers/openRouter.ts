import type { ProviderAdapter, ProviderTypeEntry } from '../../core/provider';

export const openRouterBehaviour: Omit<ProviderAdapter, keyof ProviderTypeEntry> = {
	listModels: async () => [],
};
