import { check } from "../errors";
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
  let initializing: { vaultId: string; ready: Promise<void> } | undefined;

  async function prepareStoredVault(expectedVaultId?: string) {
    // Bun derives the ID from the filename. An empty file is valid.
    if (expectedVaultId !== undefined && !deps.state.vaultStateExistsFor(expectedVaultId)) return;
    if (deps.configuredLimits) await deps.refreshStoredVaultPolicy(deps.configuredLimits);
  }

  async function ensureVaultState(vaultId: string): Promise<void> {
    check(!purged, "not_found");
    if (deps.state.vaultStateExistsFor(vaultId)) return;
    if (initializing) {
      check(initializing.vaultId === vaultId, "vault_mismatch");
      return initializing.ready;
    }

    const ready = deps.initialLimits
      .readInitialVaultLimits(vaultId)
      .then((limits) => {
        check(!purged, "not_found");
        // An intervening policy push may already have initialized this vault.
        if (!deps.state.vaultStateExistsFor(vaultId)) deps.state.ensureVaultState(vaultId, limits);
      })
      .finally(() => {
        initializing = undefined;
      });
    initializing = { vaultId, ready };
    return ready;
  }

  function acceptInitialPolicy(vaultId: string, limits: VaultStateLimits) {
    if (!purged && initializing?.vaultId === vaultId && !deps.state.vaultStateExistsFor(vaultId)) {
      deps.state.ensureVaultState(vaultId, limits);
    }
  }

  async function purge(vaultId: string) {
    // Socket close callbacks and alarms must stop scheduling before sockets close.
    purged = true;
    deps.sockets.closeAllSockets(4403, "vault deleted");
    await deps.deleteObjects(vaultId);
    await deps.purgeState();
  }

  return {
    prepareStoredVault,
    ensureVaultState,
    acceptInitialPolicy,
    purge,
    isPurged: () => purged,
  };
}
