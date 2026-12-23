import "fake-indexeddb/auto";
import Dexie from "dexie/dist/dexie.mjs";
import { SyncTokenManager, type SyncAccessClientLike } from "@synch/sync-client/access";
import { clearDexieSyncStore, createDexieSyncStore } from "../adapters/dexie-store";
import { getOrCreateLocalVaultId } from "../adapters/dexie-store/local-vault";
import { syncStoreDbName } from "../adapters/dexie-store/database";
import { snapshotVault } from "./snapshot-vault";

// Open the schema shipped in 0.7.0 before the current plugin runs any migrations.
export async function seedPlugin070Store(
  plugin: ReturnType<typeof snapshotVault>["plugin"],
  remoteVaultId: string,
  entries: object[],
) {
  const db = new Dexie(syncStoreDbName(getOrCreateLocalVaultId(plugin)));
  db.version(4).stores({
    entries:
      "&entryId,&remotePathKey,&localPathKey,pendingStatus,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId]",
    metadata: "&id",
    blobs: "&blobId",
    deferredFiles: "&entryId",
    textMerges: "&entryId",
  });
  try {
    await db.table("entries").bulkPut(entries);
    await db.table("metadata").put({
      id: "sync",
      remoteVaultId,
      lastPulledCursor: entries.length,
      progressSnapshotVersion: 1,
      progressCompletedEntries: 0,
      progressTotalEntries: entries.length,
    });
  } finally {
    db.close();
  }
}

export function offlineVault(mobile: boolean, configDir: string) {
  const vault = snapshotVault(mobile, configDir);
  return Object.assign(vault, {
    async open(
      baseUrl: string,
      vaultId: string,
      session: string,
      issueSyncToken: SyncAccessClientLike["issueSyncToken"],
    ) {
      const store = await createDexieSyncStore(vault.plugin);
      let now = Date.now();
      const tokens = new SyncTokenManager({
        getApiBaseUrl: () => baseUrl,
        getAuthSessionToken: () => session,
        getRemoteVaultId: () => vaultId,
        getLocalVaultId: () => store.readLocalVaultId(),
        syncAccessClient: { issueSyncToken },
        now: () => now,
      });
      const token = () => tokens.getTokenForActiveRemoteVault();
      return {
        store,
        token,
        async expire() {
          const current = await token();
          now = (current.expiresAt + 1) * 1000;
        },
      };
    },
    async clear() {
      vault.restore();
      await clearDexieSyncStore(vault.plugin);
    },
  });
}
