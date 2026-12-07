import { downloadVerifiedContent } from "../content-storage/read";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncStore } from "../store/ports";
import type { SyncEventGate } from "../vault/event-gate";
import type { SyncVaultAccess } from "../vault/ports";
import { removeVaultPathIfExists, writeVaultBinaryIfAbsent, writeVaultBytes } from "../vault/vault-writer";
import { stateStore } from "../state/coordination";
import type { ConfigIO } from "../wasm/operation-ports";

export function configIO(store: SyncStore, rules: ConfigIO["rules"], deps: SyncContentRuntimeDeps & {
  vaultWriter: SyncVaultAccess;
  eventGate: SyncEventGate;
  blobClient: SyncBlobClient;
  getSyncToken(): Promise<{ vaultId: string }>;
  getRemoteVaultKey(): Uint8Array;
}): ConfigIO {
  let vaultId: string | undefined;
  return {
    owners: stateStore(store), rules,
    list: async () => (await store.listRemoteStates()).map(row => [row.entryId, row.path]),
    remote: id => store.getRemoteStateById(id),
    dirty: async id => !!await store.getDirtyEntryMutation(id),
    local: id => store.getLocalStateById(id),
    current: id => store.getEntryById(id),
    async download(row) {
      vaultId ??= (await deps.getSyncToken()).vaultId;
      return downloadVerifiedContent(deps, {
        vaultId, blobId: row.blobId, expectedHash: row.hash,
        hashError: `Remote vault config ${row.entryId}@${row.revision} hash does not match metadata.`,
        ciphertext: { mergeBaseFor: row.entryId },
      });
    },
    install: (row, content, onlyIfAbsent) => deps.eventGate.suppressPaths([row.path], async () => {
      if (!content) {
        await removeVaultPathIfExists(deps.vaultWriter, row.path);
      } else if (onlyIfAbsent) {
        if (!await writeVaultBinaryIfAbsent(deps.vaultWriter, row.path, content.bytes, crypto.randomUUID())) return false;
      } else {
        await writeVaultBytes(deps.vaultWriter, row.path, content.bytes);
      }
      await store.upsertEntry(row);
      if (content?.mergeBase) await store.putBlob({ ...content.mergeBase, cachedAt: Date.now() });
      return true;
    }),
  };
}
