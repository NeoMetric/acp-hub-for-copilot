import type { ProviderAdapter, ProviderTypeEntry } from '../../core/provider';
import { openCodeGoBehaviour } from './opencodeGo';
import { openRouterBehaviour } from './openRouter';

/** The code of each provider type, by the `type` of its registry entry. */
export const PROVIDER_BEHAVIOURS: Record<string, Omit<ProviderAdapter, keyof ProviderTypeEntry>> = {
	'opencode-go': openCodeGoBehaviour,
	'openrouter': openRouterBehaviour,
};
