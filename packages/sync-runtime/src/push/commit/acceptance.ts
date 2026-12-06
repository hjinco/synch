import { decryptSyncMetadata, encryptSyncMetadata } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { SyncPushAcceptanceStore } from "../../store/ports";
import type { AcceptedPushMutationRow, PendingMutationRow, SyncEntryStateRow } from "../../store/records";

// Crypto can yield while another edit or pull changes an entry. Commit only
// if every snapshot still matches inside the store's transaction.
export async function applyAcceptedPushBatch(
  store: SyncPushAcceptanceStore,
  accepted: readonly AcceptedPushMutationRow[],
  remoteVaultKey: Uint8Array,
): Promise<void> {
  if (!accepted.length) return;
  const ids = accepted.map(item => item.mutation.entryId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshots = await store.readPushEntries(ids);
    const writes = await Promise.all(accepted.map(async (item, index) => {
      const expected = snapshots[index];
      return {
        expected,
        next: await applyAcceptance(expected, item, remoteVaultKey),
        blob: item.remoteCacheBlob ?? null,
      };
    }));
    if (await store.commitPushEntries(writes)) return;
  }
  throw new Error("Accepted push batch changed while applying; retry limit exceeded.");
}

async function applyAcceptance(
  current: SyncEntryStateRow | null,
  item: AcceptedPushMutationRow,
  key: Uint8Array,
): Promise<SyncEntryStateRow> {
  // A pull can finish before an older acknowledgement reaches this device.
  if (current?.remote && current.remote.revision > item.acceptedRevision) return current;

  const { mutation, metadata, acceptedRevision, acceptedAt } = item;
  const { entryId } = mutation;
  const deleted = mutation.op === "delete";
  const base = {
    entryId, path: metadata.path, revision: acceptedRevision, deleted,
    blobId: deleted ? null : item.remoteBlobId,
    hash: deleted ? null : item.localHash,
  };
  let local = current?.local ?? null;
  if (!deleted && (!local || (local.hash === mutation.hash && local.path === metadata.path))) {
    local = {
      entryId, path: metadata.path, blobId: item.remoteBlobId, hash: item.localHash,
      deleted: false, updatedAt: acceptedAt,
      localMtime: local?.localMtime ?? null, localSize: local?.localSize ?? null,
    };
  }
  const pending = current?.dirty;
  const dirty = pending && pending.mutationId !== mutation.mutationId
    ? await rebase(pending, item, key) : null;
  return { entryId, remote: { ...base, updatedAt: acceptedAt }, base, local, dirty };
}

async function rebase(pending: PendingMutationRow, item: AcceptedPushMutationRow, key: Uint8Array) {
  const metadata = await decryptSyncMetadata(key, pending.encryptedMetadata, metadataContextFromPendingMutation(pending));
  const next = {
    ...pending, baseRevision: item.acceptedRevision, baseBlobId: item.remoteBlobId, baseHash: item.localHash,
  };
  return {
    ...next,
    encryptedMetadata: await encryptSyncMetadata(key, metadata, metadataContextFromPendingMutation(next)),
  };
}
