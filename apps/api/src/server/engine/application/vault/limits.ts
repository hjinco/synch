import type { VaultConnections } from "../ports/session";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { HealthStateStore } from "../ports/health-store";
import { equalLimits, publicLimits, type VaultStateLimits } from "../../domain/vault-health/state";

type Dependencies = {
  state: Pick<CoordinatorStateStore, "readVaultId" | "readVaultLimits" | "applyVaultPolicy">;
  healthStore: Pick<HealthStateStore, "readStorageStatus">;
  sockets: Pick<VaultConnections, "broadcastPolicyUpdated">;
  scheduleSummaryFlush: () => Promise<void>;
};

export function createLimitControls({
  state,
  healthStore,
  sockets,
  scheduleSummaryFlush,
}: Dependencies) {
  /**
   * Apply limits to the vault this coordinator already holds, if they differ
   * from the stored ones. Does nothing for an uninitialized or purged vault.
   */
  async function refreshStoredVaultPolicy(limits: VaultStateLimits): Promise<{ applied: boolean }> {
    const vaultId = state.readVaultId();
    if (!vaultId) return { applied: false };
    const current = state.readVaultLimits();
    if (equalLimits(current, limits)) {
      return { applied: false };
    }
    return applyVaultPolicy(vaultId, limits);
  }

  async function applyVaultPolicy(
    vaultId: string,
    limits: VaultStateLimits,
  ): Promise<{ applied: boolean }> {
    const applied = state.applyVaultPolicy(vaultId, limits);
    if (applied) {
      await scheduleSummaryFlush();
      sockets.broadcastPolicyUpdated({
        policy: publicLimits(limits),
        storageStatus: healthStore.readStorageStatus(),
      });
    }
    return { applied };
  }

  return { applyVaultPolicy, refreshStoredVaultPolicy };
}
