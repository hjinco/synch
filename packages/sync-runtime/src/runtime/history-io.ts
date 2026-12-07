import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { downloadVerifiedContent } from "../content-storage/read";
import { decryptSyncMetadata, encryptSyncMetadata } from "../crypto/crypto";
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
  const decrypt: HistoryIO["decrypt"] = (cipher, context) =>
    decryptSyncMetadata(deps.getRemoteVaultKey(), cipher, context);
  return {
    connection: deps.connection,
    decrypt,
    store() {
      const store = deps.getStore();
      return {
        entry: path => store.getEntryByPath(path),
        dirty: async id => !!await store.getDirtyEntryMutation(id),
        async reseal(cipher, source, target) {
          const metadata = await decrypt(cipher, source);
          return encryptSyncMetadata(deps.getRemoteVaultKey(), metadata, target);
        },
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
