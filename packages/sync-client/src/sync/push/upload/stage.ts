import { FileTransferLog } from "../../diagnostics/file-transfer";
import { isAutoMergeTextPath } from "../../conflict/text-merge-policy";
import { SyncBlobUploadError } from "../../remote/transfer/blob-client";
import type { PendingMutationRow } from "../../store/records";
import type { PushMutationDeps } from "../types";

export function referencesBaseBlob(mutation: PendingMutationRow): boolean {
  return mutation.op === "upsert" && mutation.baseRevision > 0 &&
    mutation.blobId !== null && mutation.blobId === mutation.baseBlobId &&
    mutation.hash !== null && mutation.hash === mutation.baseHash;
}

function hasRemoteBlob(staged: Set<string>, mutation: PendingMutationRow, blobId: string): boolean {
  return staged.has(blobId) || referencesBaseBlob(mutation);
}

/** Undefined needs fresh encryption. Null means the verified binary needs no local copy. */
export function reusablePayload(
  deps: Pick<PushMutationDeps, "remotelyStagedBlobIds" | "blobRetryCache">,
  vaultId: string, mutation: PendingMutationRow, blobId: string, path: string,
): Uint8Array | null | undefined {
  if (!hasRemoteBlob(deps.remotelyStagedBlobIds, mutation, blobId)) return undefined;
  if (!isAutoMergeTextPath(path)) return null;
  return deps.blobRetryCache?.get(mutation, vaultId) ?? undefined;
}

export async function stageBlob(
  deps: Pick<PushMutationDeps, "remotelyStagedBlobIds" | "blobRetryCache" | "assertUploadAllowed" | "blobClient">,
  transfer: FileTransferLog,
  vaultId: string,
  mutation: PendingMutationRow,
  blobId: string,
  path: string,
  encryptedBytes: Uint8Array | null,
): Promise<{ kind: "staged"; encryptedBytes: Uint8Array | null } | { kind: "tooLarge"; size: number } | { kind: "quota" }> {
  const retainEncryptedBytes = isAutoMergeTextPath(path);
  if (!hasRemoteBlob(deps.remotelyStagedBlobIds, mutation, blobId)) {
    if (!encryptedBytes) throw new Error("Upload needs a verified encrypted payload.");
    try {
      const beforeRequest = () => deps.assertUploadAllowed?.(path);
      beforeRequest();
      await deps.blobClient.uploadBlob(vaultId, blobId, encryptedBytes, transfer, beforeRequest);
    } catch (error) {
      if (!(error instanceof SyncBlobUploadError) || error.status !== 413) throw error;
      return error.code === "quota_exceeded"
        ? { kind: "quota" }
        : { kind: "tooLarge", size: encryptedBytes.byteLength };
    }
    deps.remotelyStagedBlobIds.add(blobId);
  }

  if (retainEncryptedBytes && encryptedBytes) {
    deps.blobRetryCache?.put(mutation, vaultId, encryptedBytes);
  }

  return { kind: "staged", encryptedBytes: retainEncryptedBytes ? encryptedBytes : null };
}
