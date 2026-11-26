import providersJson from '../../registry/providers.json';
import { PROVIDER_BEHAVIOURS } from '../adapters/providers';
import type { ProviderAdapter, ProviderTypeEntry } from './provider';

export const PROVIDER_REGISTRY: ProviderTypeEntry[] = (providersJson as { providers: ProviderTypeEntry[] }).providers;

export const PROVIDER_ADAPTERS: ProviderAdapter[] = PROVIDER_REGISTRY.map(entry => {
	const behaviour = PROVIDER_BEHAVIOURS[entry.type];
	if (!behaviour) {
		throw new Error(`Provider type ${entry.type} has no adapter.`);
	}
	return { ...entry, ...behaviour };
});

export function findProviderAdapter(type: string): ProviderAdapter | undefined {
	return PROVIDER_ADAPTERS.find(adapter => adapter.type === type);
}
