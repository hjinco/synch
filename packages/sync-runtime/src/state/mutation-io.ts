import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import { metadataContextFromPendingMutation } from "../crypto/mutation-metadata";
import type { SyncVaultPathAliases } from "../vault/ports";
import type { MutationIO, PathIO } from "../wasm/local-ports";

export function mutationIO(context: () => Pick<SyncCryptoContext, "encryptMetadata">): MutationIO {
  return {
    uuid: () => crypto.randomUUID(),
    now: () => Date.now(),
    encrypt: (path, hash, identity) => context().encryptMetadata({ path, hash }, identity),
  };
}

export function localIO(getKey: () => Uint8Array, vault: SyncVaultPathAliases) {
  let crypto: SyncCryptoContext | undefined;
  const context = () => crypto ??= createSyncCryptoContext(getKey());
  return {
    ...mutationIO(context),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
    async decrypt(pending: Parameters<PathIO["decrypt"]>[0]) {
      return (await context().decryptMetadata(pending.encryptedMetadata, metadataContextFromPendingMutation(pending))).path;
    },
    dispose: () => crypto?.dispose(),
  };
}
