import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { downloadVerifiedContent } from "../content-storage/read";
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
    store() {
      const store = deps.getStore();
      return {
        entry: path => store.getEntryByPath(path),
        dirty: async id => !!await store.getDirtyEntryMutation(id),
      };
    },
    async download(blobId, expectedHash) {
      const { vaultId } = await deps.getSyncToken();
      const { bytes } = await downloadVerifiedContent(deps, {
        vaultId, blobId, expectedHash, ciphertext: "discard",
        hashError: "Version preview hash does not match metadata.",
      });
      return bytes;
    },
    text(bytes) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return null;
      }
    },
  };
}
