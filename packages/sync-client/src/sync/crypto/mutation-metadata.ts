import type { SyncMetadataCryptoContext } from "./crypto";

export function metadataContextFromPendingMutation(
  mutation: Omit<SyncMetadataCryptoContext, "revision"> & { baseRevision: number },
): SyncMetadataCryptoContext {
  return {
    entryId: mutation.entryId,
    revision: mutation.baseRevision + 1,
    op: mutation.op,
    blobId: mutation.blobId,
  };
}
