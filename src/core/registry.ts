import registryJson from '../../registry/agents.json';
import type { RegistryAgent, RegistryFile } from './vendors';

export const REGISTRY: RegistryFile = registryJson as RegistryFile;

/** The registry entry of an agent or of an account of it, whose id is the agent's followed by the account's name. */
export function registryAgentOf(agentId: string): RegistryAgent | undefined {
	return REGISTRY.agents.find(agent => agent.id === agentId || agentId.startsWith(`${agent.id}-`));
}

/** The registry entry of a bundled agent; throws for an id that is not in the registry. */
export function registryAgent(id: string): RegistryAgent {
	const agent = REGISTRY.agents.find(entry => entry.id === id);
	if (!agent) {
		throw new Error(`Agent "${id}" is not in registry/agents.json.`);
	}
	return agent;
}
