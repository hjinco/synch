import { retrySyncStateWork, syncStateCoordinator, withSyncState } from "../../state/concurrency/coordinator";
import type { SyncContentRuntimeDeps } from "../../content/content-runtime";
import { decryptSyncBlob } from "../../crypto/crypto";
import { isPortableVaultPath } from "../../rules/portable-path";
import { shouldSyncVaultConfigPath, type VaultConfigSyncRules } from "../../rules/vault-config-rules";
import type { SyncEventGate } from "../../vault/event-gate";
import type { SyncBlobClient } from "../../remote/transfer/blob-client";
import type { SyncTokenResponse } from "../../remote/access/client";
import type { SyncStore } from "../../store/ports";
import type { SyncVaultAccess } from "../../vault/ports";
import { removeVaultPathIfExists, writeVaultBinaryIfAbsent, writeVaultBytes } from "../../vault/vault-writer";

export interface ReapplyRemoteVaultConfigDeps extends SyncContentRuntimeDeps {
  store: SyncStore;
  getRules: () => VaultConfigSyncRules;
  configDir: string;
  vaultWriter: SyncVaultAccess;
  eventGate: SyncEventGate;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getRemoteVaultKey: () => Uint8Array;
}

export async function reapplyAllowedRemoteVaultConfig(
  deps: ReapplyRemoteVaultConfigDeps,
  restoreDeletedIds?: readonly string[],
): Promise<number> {
  const contentRuntime = deps.contentRuntime;
  const { store } = deps;
  if (!deps.getRules().enabled) return 0;
  const allowed = (path: string) =>
    isPortableVaultPath(path) && shouldSyncVaultConfigPath(path, deps.getRules(), deps.configDir);
  const ids = restoreDeletedIds ?? (await store.listRemoteStates())
    .filter(entry => entry.path && allowed(entry.path)).map(entry => entry.entryId);
  let token: SyncTokenResponse | undefined;
  let applied = 0;
  for (const entryId of ids) {
    applied += await retrySyncStateWork(async () => {
      const snapshot = syncStateCoordinator(store).watch();
      try {
        const remote = await store.getRemoteStateById(entryId);
        if (!remote?.path || !allowed(remote.path)) return 0;
        if (await store.getDirtyEntryMutation(remote.entryId)) return 0;
        const local = await store.getLocalStateById(remote.entryId);
        // Automatic retries only fill a still-missing, previously canceled setting.
        if (restoreDeletedIds && (!local?.deleted || remote.deleted)) return 0;
        const current = local ? await store.getEntryById(remote.entryId) : null;
        if (local && current && local.deleted === remote.deleted &&
            current.revision === remote.revision && current.blobId === remote.blobId &&
            current.hash === remote.hash) return 0;

        let encryptedBytes: Uint8Array | null = null;
        let bytes: Uint8Array | null = null;
        if (!remote.deleted) {
          if (!remote.blobId) return 0;
          token ??= await deps.getSyncToken();
          encryptedBytes = await deps.blobClient.downloadBlob(token.vaultId, remote.blobId);
          const hashed = await contentRuntime.hashAndReturnBytes(await decryptSyncBlob(
            deps.getRemoteVaultKey(), encryptedBytes, { blobId: remote.blobId },
          ));
          bytes = hashed.bytes;
          if (hashed.hash !== remote.hash) {
            throw new Error(`Remote vault config ${remote.entryId}@${remote.revision} hash does not match metadata.`);
          }
        }

        const path = remote.path;
        return await withSyncState(store, { entryIds: [remote.entryId], paths: [path] }, async () =>
          await deps.eventGate.suppressPaths([path], async () => {
            if (!allowed(path)) return 0;
            if (remote.deleted) {
              await removeVaultPathIfExists(deps.vaultWriter, path);
            } else if (local?.deleted) {
              // A setting may have been recreated while sync was off or during download.
              if (!await writeVaultBinaryIfAbsent(deps.vaultWriter, path, bytes!, crypto.randomUUID())) return 0;
            } else {
              await writeVaultBytes(deps.vaultWriter, path, bytes!);
            }
            await store.upsertEntry({
              entryId: remote.entryId, path, revision: remote.revision,
              blobId: remote.deleted ? null : remote.blobId, hash: remote.hash,
              deleted: remote.deleted, updatedAt: remote.updatedAt,
              localMtime: null, localSize: null,
            });
            if (encryptedBytes && remote.blobId) {
              await store.putBlob({
                blobId: remote.blobId, hash: remote.hash, encryptedBytes,
                role: "remote", refEntryId: remote.entryId, cachedAt: Date.now(),
              });
            }
            return 1;
          }), snapshot,
        );
      } finally {
        snapshot.dispose();
      }
    });
  }
  return applied;
}
