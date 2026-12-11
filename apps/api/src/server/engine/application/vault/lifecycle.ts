import type { VaultConnections } from "../ports/session";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { VaultStateLimits } from "../../domain/vault-health/state";

export interface InitialVaultLimitReader {
	readInitialVaultLimits(vaultId: string): Promise<VaultStateLimits>;
}

type Dependencies = {
	state: Pick<CoordinatorStateStore, "vaultStateExistsFor" | "ensureVaultState">;
	initialLimits: InitialVaultLimitReader;
	configuredLimits?: VaultStateLimits;
	refreshStoredVaultPolicy(limits: VaultStateLimits): Promise<{ applied: boolean }>;
	sockets: Pick<VaultConnections, "closeAllSockets">;
	deleteObjects(vaultId: string): Promise<void>;
	purgeState(): Promise<void>;
};

export function createLifecycle(deps: Dependencies) {
	let purged = false;

	async function prepareStoredVault(expectedVaultId?: string) {
		// Node derives the ID from the filename. An empty file is valid.
		if (expectedVaultId !== undefined && !deps.state.vaultStateExistsFor(expectedVaultId)) return;
		if (deps.configuredLimits) await deps.refreshStoredVaultPolicy(deps.configuredLimits);
	}

	async function ensureVaultState(vaultId: string): Promise<void> {
		if (deps.state.vaultStateExistsFor(vaultId)) {
			return;
		}

		const initialLimits = await deps.initialLimits.readInitialVaultLimits(vaultId);
		deps.state.ensureVaultState(vaultId, initialLimits);
	}

	async function purge(vaultId: string) {
		// Socket close callbacks and alarms must stop scheduling before sockets close.
		purged = true;
		deps.sockets.closeAllSockets(4403, "vault deleted");
		await deps.deleteObjects(vaultId);
		await deps.purgeState();
	}

	return { prepareStoredVault, ensureVaultState, purge, isPurged: () => purged };
}
