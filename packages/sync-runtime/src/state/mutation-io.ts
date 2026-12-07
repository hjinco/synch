import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import type { SyncVaultPathAliases } from "../vault/ports";
import type { MutationIO } from "../wasm/local-ports";

export function mutationIO(context: () => Pick<SyncCryptoContext, "share">): MutationIO {
  return {
    uuid: () => crypto.randomUUID(),
    now: () => Date.now(),
    cipher: () => context().share(),
  };
}

export function localIO(getKey: () => Uint8Array, vault: SyncVaultPathAliases) {
  let crypto: SyncCryptoContext | undefined;
  const context = () => crypto ??= createSyncCryptoContext(getKey());
  return {
    ...mutationIO(context),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
    dispose: () => crypto?.dispose(),
  };
}
