import type { SettingSpec } from './adapter';
import type { ManifestEntry } from '../adapters/generic';

/** A group of an agent's own tools. `off` is the JSON fragment the agent's mechanism takes to switch the group off; without it (and not `required`) the group is read-only. */
export interface ToolGroupSpec {
	id: string;
	label: string;
	names: string[];
	required?: boolean;
	off?: Record<string, unknown>;
}

/** The tools of an agent, for the agent runs only. `apps.off` holds `"{id}"` where an app's id goes. */
export interface ToolCatalogueSpec {
	groups: ToolGroupSpec[];
	apps?: { label: string; off: Record<string, unknown> };
}

export interface RegistryAgent {
	id: string;
	displayName: string;
	mcpToolName?: string;
	/** Arguments the agent adds to the input it shows of an MCP tool call and does not pass to the tool; read by the agent runs only. */
	mcpToolInputExtras?: string[];
	listRequiredArguments?: boolean;
	/** The ACP config options (id to value) that put the agent's own session in each approval level; read by the agent runs only. */
	sessionModes?: { manual?: Record<string, string>; allowAll?: Record<string, string> };
	/** The agent's own tools and how to switch them off; read by the agent runs only. */
	tools?: ToolCatalogueSpec;
	exampleModels?: string[];
	settings: SettingSpec[];
	install?: ManifestEntry['install'];
	launch?: ManifestEntry['launch'];
	auth?: ManifestEntry['auth'];
}

export interface RegistryFile {
	commonSettings: SettingSpec[];
	agents: RegistryAgent[];
}

/**
 * The Agents window does not load this extension's manifest, so it labels a
 * vendor by capitalising its id. A readable id keeps that label readable.
 */
export function vendorOf(agentId: string): string {
	return `${agentId.charAt(0).toUpperCase()}${agentId.slice(1)} Agent`;
}

/** The name a key-based provider is shown under, which is also its picker group. */
export function providerDisplayName(typeDisplayName: string, label: string): string {
	return label ? `${typeDisplayName} · ${label}` : typeDisplayName;
}

type JsonObject = Record<string, unknown>;

/** The prefix of the settings a previous version generated for each agent. */
const AGENT_SETTING_PREFIX = 'acpHub.agents.';

export function activationEventsOf(registry: RegistryFile): string[] {
	return [
		'onStartupFinished',
		...registry.agents.map(agent => `onLanguageModelChatProvider:${vendorOf(agent.id)}`),
	];
}

/**
 * Returns a copy of package.json with the generated parts replaced: the
 * vendors and the activation events. An agent's settings are no longer
 * contributed — the sidebar and the store's `config.json` hold them — so the
 * ones a previous version generated are dropped, and every setting the
 * extension itself declares stays as it is. A setting it declares as
 * deprecated carries a `deprecationMessage`, so it is hand-written and stays
 * while everything generated goes.
 */
export function applyRegistry(packageJson: JsonObject, registry: RegistryFile): JsonObject {
	const contributes = { ...(packageJson.contributes as JsonObject) };
	contributes.languageModelChatProviders = registry.agents.map(agent => ({
		vendor: vendorOf(agent.id),
		displayName: agent.displayName,
	}));
	const configuration = contributes.configuration as { properties?: Record<string, JsonObject> } | undefined;
	if (configuration?.properties) {
		contributes.configuration = {
			...configuration,
			properties: Object.fromEntries(
				Object.entries(configuration.properties).filter(([key, value]) => !key.startsWith(AGENT_SETTING_PREFIX) || typeof value.deprecationMessage === 'string'),
			),
		};
	}

	return {
		...packageJson,
		activationEvents: activationEventsOf(registry),
		contributes,
	};
}
