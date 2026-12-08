import { testPush } from "../operations";
import { hashBytes } from "../../content/content";
import { SyncContentRuntime } from "../../content/content-runtime";
import { encryptSyncMetadata } from "../../crypto/crypto";
import type { SyncStore } from "../../store/ports";
import type { SyncEntryStateRow } from "../../store/records";
import { createToken } from "./sync";
import { getEntryStateById, markEntryDirty } from "../entries";

// Pause after the first server reply so a concurrent edit stays observable.
export async function pushWithConcurrentEdit(
  store: SyncStore, key: Uint8Array,
  file: { entryId: string; path: string; blobId: string; baseRevision: number },
  duringCommit: () => Promise<void>,
): Promise<{ hash: string; before: SyncEntryStateRow | null }> {
  const { entryId, path, blobId, baseRevision } = file;
  const bytes = new TextEncoder().encode("uploaded version");
  const hash = await hashBytes(bytes);
  const revision = baseRevision + 1;
  const encryptedMetadata = await encryptSyncMetadata(key, { path, hash }, { entryId, revision, op: "upsert", blobId });
  await markEntryDirty(store, {
    entryId, mutationId: "sent", op: "upsert", baseRevision, blobId, hash, encryptedMetadata, createdAt: 1,
  });
  const contentRuntime = new SyncContentRuntime();
  let before: SyncEntryStateRow | null = null;
  let replied = false;
  try {
    const service = testPush({
      contentRuntime, getSyncStore: () => store, getSyncToken: async () => createToken(), getRemoteVaultKey: () => key,
      blobClient: { uploadBlob: async () => {} }, fileReader: { readBytes: async () => bytes },
    });
    const result = await service.pushPendingMutations({
      maxFileSizeBytes: 0,
      async commitMutations(batch) {
        if (batch.length !== 1 || batch[0].entryId !== entryId) throw new Error("Unexpected test batch");
        await duringCommit();
        before = await getEntryStateById(store, entryId);
        replied = true;
        return { cursor: 2, results: [{ status: "accepted", mutationId: batch[0].mutationId, entryId, revision, cursor: 2 }] };
      },
    }, undefined, () => replied);
    if (result.mutationsPushed !== 1) throw new Error("Expected one accepted mutation");
    return { hash, before };
  } finally {
    await contentRuntime.dispose();
  }
}
