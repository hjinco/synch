import type { VaultPurgeService } from "./purge/run";
import type { VaultPurgeResult } from "./types";
import { VaultApplicationError } from "./errors";
import { canRequestVaultDeletion } from "./policy";
import type { VaultStore } from "./storage/contracts";

type DeleteDependencies = {
  purge: Pick<VaultPurgeService, "attempt">;
  store: Pick<VaultStore, "readVaultAuthorizationFacts" | "beginVaultDeletion">;
};

export async function deleteVault(
  deps: DeleteDependencies,
  userId: string,
  vaultId: string,
): Promise<VaultPurgeResult> {
  if (!canRequestVaultDeletion(await deps.store.readVaultAuthorizationFacts(userId, vaultId))) {
    throw new VaultApplicationError("forbidden");
  }

  const { job, status } = await deps.store.beginVaultDeletion(vaultId);

  return { vaultId, deletionStatus: job ? await deps.purge.attempt(job) : (status ?? "deleted") };
}
