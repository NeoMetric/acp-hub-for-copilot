import type { AcpTokenUsage } from '../acp/protocol';
import type { ProviderCatalog } from './catalog';
import type { ProviderDirectory } from './directory';

/** What the forwarding route needs from the engine: the providers, their models, and where a finished turn is counted. */
export interface ProviderRuntime {
	readonly directory: ProviderDirectory;
	readonly catalog: ProviderCatalog;
	/** Records a finished turn in the ledger and the usage store. */
	recordTurn(providerId: string, usage: AcpTokenUsage, workspace: string | undefined): void;
}
