import { FileTransferLog } from "../../diagnostics/file-transfer";
import { isAutoMergeTextPath } from "../../conflict/text-merge-policy";
import { SyncBlobUploadError } from "../../remote/transfer/blob-client";
import type { PendingMutationRow } from "../../store/records";
import type { PushMutationDeps } from "../types";

/** Undefined needs fresh encryption. Null means the staged binary has no local consumer. */
export function reusablePayload(
  deps: Pick<PushMutationDeps, "remotelyStagedBlobIds" | "blobRetryCache">,
  vaultId: string, mutation: PendingMutationRow, blobId: string, path: string,
): Uint8Array | null | undefined {
  if (!deps.remotelyStagedBlobIds.has(blobId)) return undefined;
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
  const staged = deps.remotelyStagedBlobIds.has(blobId);
  const retainEncryptedBytes = isAutoMergeTextPath(path);
  if (!staged) {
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
