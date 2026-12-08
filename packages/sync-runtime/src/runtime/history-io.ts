import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { blobFetch } from "./blob-fetch";
import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncStore } from "../store/ports";
import type { HistoryIO } from "../wasm/history-ports";

export function historyIO(deps: SyncContentRuntimeDeps & {
  connection: HistoryIO["connection"];
  getStore(): SyncStore;
  getRemoteVaultKey(): Uint8Array;
  getSyncToken(): Promise<{ vaultId: string }>;
  blobClient: SyncBlobClient;
}): HistoryIO {
  let crypto: SyncCryptoContext | undefined;
  return {
    connection: deps.connection,
    cipher: () => (crypto ??= createSyncCryptoContext(deps.getRemoteVaultKey())).share(),
    store: () => deps.getStore(),
    blobs: blobFetch(deps),
    text(bytes) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return null;
      }
    },
  };
}
