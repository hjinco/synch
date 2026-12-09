import { blobFetch } from "./blob-fetch";
import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncStore } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess } from "../vault/ports";
import { removeVaultPathIfExists, writeVaultBinaryIfAbsent, writeVaultBytes } from "../vault/vault-writer";
import { stateStore } from "../state/coordination";
import type { ConfigIO } from "../wasm/operation-ports";

export function configIO(store: SyncStore, rules: ConfigIO["rules"], deps: SyncContentRuntimeDeps & {
  vaultWriter: SyncVaultAccess;
  eventGate: Pick<SyncEventGateLike, "holdPaths">;
  blobClient: SyncBlobClient;
  getSyncToken(): Promise<{ vaultId: string }>;
  getRemoteVaultKey(): Uint8Array;
}): ConfigIO {
  let vaultId: Promise<{ vaultId: string }> | undefined;
  let keys: SyncCryptoContext | undefined;
  return {
    owners: stateStore(store), rules, tables: store,
    // One token per restore, as before.
    blobs: blobFetch({ ...deps, getSyncToken: () => vaultId ??= deps.getSyncToken() }),
    cipher: () => (keys ??= createSyncCryptoContext(deps.getRemoteVaultKey())).share(),
    suppress: path => deps.eventGate.holdPaths([path]),
    remove: path => removeVaultPathIfExists(deps.vaultWriter, path),
    create: (path, bytes) => writeVaultBinaryIfAbsent(deps.vaultWriter, path, bytes, crypto.randomUUID()),
    write: (path, bytes) => writeVaultBytes(deps.vaultWriter, path, bytes),
  };
}
