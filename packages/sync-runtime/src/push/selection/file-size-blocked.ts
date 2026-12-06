import { isPortableVaultPath } from "../../rules/portable-path";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import { decryptSyncMetadata } from "../../crypto/crypto";
import type { SyncStore } from "../../store/ports";
import type { PendingMutationBlockedReason } from "../../store/records";

export interface SyncBlockedSyncFile {
  path: string;
  encryptedSizeBytes: number | null;
  maxFileSizeBytes: number | null;
  reason: PendingMutationBlockedReason;
}

export async function listBlockedSyncFiles(
  store: SyncStore,
  remoteVaultKey: Uint8Array,
): Promise<SyncBlockedSyncFile[]> {
  const mutations = (await Promise.all([
    store.listBlockedDirtyEntriesByReason("file_too_large"),
    store.listBlockedDirtyEntriesByReason("incompatible_path"),
  ])).flat();
  const byPath = new Map<string, SyncBlockedSyncFile>();
  for (const mutation of mutations) {
    if (mutation.op !== "upsert") {
      continue;
    }

    const metadata = await decryptSyncMetadata(
      remoteVaultKey,
      mutation.encryptedMetadata,
      metadataContextFromPendingMutation(mutation),
    );
    byPath.set(metadata.path, {
      path: metadata.path,
      reason: mutation.blockedReason ?? "file_too_large",
      encryptedSizeBytes: mutation.blockedEncryptedSizeBytes ?? null,
      maxFileSizeBytes: mutation.blockedMaxFileSizeBytes ?? null,
    });
  }

  // Pull already persists decrypted remote metadata even when applying the
  // file was rejected. Derive remote warnings from that state so they survive
  // restarts and disappear when the remote path is renamed or deleted.
  for (const remote of await store.listRemoteStates()) {
    if (!remote.deleted && remote.path && !isPortableVaultPath(remote.path)) {
      byPath.set(remote.path, {
        path: remote.path,
        reason: "incompatible_path",
        encryptedSizeBytes: null,
        maxFileSizeBytes: null,
      });
    }
  }
  return [...byPath.values()];
}
