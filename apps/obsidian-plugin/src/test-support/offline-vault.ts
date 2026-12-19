import "fake-indexeddb/auto";
import { SyncTokenManager, type SyncAccessClientLike } from "@synch/sync-client/access";
import { clearDexieSyncStore, createDexieSyncStore } from "../adapters/dexie-store";
import { snapshotVault } from "./snapshot-vault";

export function offlineVault(mobile: boolean) {
  const vault = snapshotVault(mobile);
  return Object.assign(vault, {
    async open(baseUrl: string, vaultId: string, session: string, issueSyncToken: SyncAccessClientLike["issueSyncToken"]) {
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
        store, token,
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
