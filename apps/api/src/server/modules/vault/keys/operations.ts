import type { VaultBootstrapRecord, VaultKeyEnvelope, VaultKeyWrapperRecord } from "../types";
import { VaultApplicationError } from "../errors";
import type { VaultStore } from "../storage/contracts";
import { canAccessVault } from "../policy";

export async function getVaultBootstrap(
  store: Pick<VaultStore, "readVaultBootstrapForUser">,
  userId: string,
  vaultId: string,
): Promise<VaultBootstrapRecord> {
  const bootstrap = await store.readVaultBootstrapForUser(userId, vaultId);
  if (!bootstrap) {
    throw new VaultApplicationError("forbidden");
  }

  return bootstrap;
}

export async function replacePasswordWrapper(
  store: Pick<
    VaultStore,
    "readVaultAuthorizationFacts" | "readAccessibleVaultForUser" | "upsertPasswordWrapperForUser"
  >,
  userId: string,
  vaultId: string,
  envelope: VaultKeyEnvelope,
): Promise<VaultKeyWrapperRecord> {
  if (!canAccessVault(await store.readVaultAuthorizationFacts(userId, vaultId))) {
    throw new VaultApplicationError("forbidden");
  }
  const vault = await store.readAccessibleVaultForUser(userId, vaultId);
  if (
    !vault ||
    envelope.keyVersion !== vault.activeKeyVersion ||
    (envelope.version === 2 &&
      (envelope.binding?.userId !== userId || envelope.binding?.vaultId !== vaultId))
  )
    throw new VaultApplicationError("forbidden");

  return await store.upsertPasswordWrapperForUser(userId, vaultId, envelope);
}
