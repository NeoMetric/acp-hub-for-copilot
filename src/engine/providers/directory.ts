import type { ProviderAdapter, ProviderCall } from '../../core/provider';
import { providerDisplayName } from '../../core/vendors';
import { readProviders, type ProviderRecord } from '../../core/providerRecords';
import { PROVIDER_ADAPTERS } from '../../core/providers';
import { settingKey, type ConfigReader } from '../../core/settings';
import type { Log } from '../ports/host';
import type { SecretStore } from '../ports/state';

export interface ConfiguredProvider {
	readonly id: string;
	readonly record: ProviderRecord;
	/** What the provider's model ids start with. */
	readonly prefix: string;
	/** Earlier prefixes that still reach the provider. */
	readonly aliases: readonly string[];
	readonly adapter: ProviderAdapter;
	readonly displayName: string;
	readonly baseUrl: string;
	readonly headers: Record<string, string>;
}

/** The key-based providers the user configured, read live from the settings so an edit needs no restart. */
export class ProviderDirectory {
	readonly fetch: typeof fetch;
	private readonly adapters: readonly ProviderAdapter[];
	/** Warnings already logged, so reading the settings on every request does not repeat them. */
	private readonly warned = new Set<string>();

	constructor(private readonly deps: { settings: ConfigReader; secrets: SecretStore; adapters?: readonly ProviderAdapter[]; fetch?: typeof fetch; log: Log }) {
		this.adapters = deps.adapters ?? PROVIDER_ADAPTERS;
		this.fetch = deps.fetch ?? globalThis.fetch;
	}

	adapterList(): readonly ProviderAdapter[] {
		return this.adapters;
	}

	adapterOf(type: string): ProviderAdapter | undefined {
		return this.adapters.find(adapter => adapter.type === type);
	}

	list(): ConfiguredProvider[] {
		const warn = (message: string) => {
			if (!this.warned.has(message)) {
				this.warned.add(message);
				this.deps.log(message, 'warn');
			}
		};
		const records = readProviders(this.deps.settings, warn, type => this.adapters.find(adapter => adapter.type === type));
		const providers: ConfiguredProvider[] = [];
		for (const record of records) {
			const adapter = this.adapters.find(candidate => candidate.type === record.type);
			if (adapter) {
				providers.push({
					id: record.id,
					record,
					prefix: record.prefix,
					aliases: record.aliases,
					adapter,
					displayName: providerDisplayName(adapter.displayName, record.label),
					baseUrl: record.baseUrl ?? adapter.defaultBaseUrl,
					headers: { ...record.headers },
				});
			}
		}
		return providers;
	}

	find(id: string): ConfiguredProvider | undefined {
		return this.list().find(provider => provider.id === id);
	}

	isEnabled(id: string): boolean {
		return this.deps.settings.get<boolean>(settingKey(id, 'enabled')) !== false;
	}

	keyOf(id: string): Promise<string | undefined> {
		return this.deps.secrets.get(id).then(key => key || undefined);
	}

	async callOf(id: string): Promise<ProviderCall | undefined> {
		const provider = this.find(id);
		const key = await this.keyOf(id);
		if (!provider || !key) {
			return undefined;
		}
		return { baseUrl: provider.baseUrl, key, headers: provider.headers, fetch: this.fetch };
	}
}
