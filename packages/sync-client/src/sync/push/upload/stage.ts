import { FileTransferLog } from "../../diagnostics/file-transfer";
import { isAutoMergeTextPath } from "../../conflict/text-merge-policy";
import { SyncBlobUploadError } from "../../remote/transfer/blob-client";
import type { PendingMutationRow } from "../../store/records";
import type { PushMutationDeps } from "../types";

export async function stageBlob(
  deps: Pick<PushMutationDeps, "remotelyStagedBlobIds" | "blobRetryCache" | "syncCryptoContext" | "assertUploadAllowed" | "blobClient">,
  transfer: FileTransferLog,
  vaultId: string,
  mutation: PendingMutationRow,
  blobId: string,
  path: string,
  bytes: Uint8Array,
): Promise<{ kind: "staged"; encryptedBytes: Uint8Array | null } | { kind: "tooLarge"; size: number } | { kind: "quota" }> {
  const staged = deps.remotelyStagedBlobIds.has(blobId);
  const retainEncryptedBytes = isAutoMergeTextPath(path);
  // The caller validates the hash before staging, even when upload can be reused.
  // Binary payloads have no local consumer after staging; Markdown needs a
  // merge base, regenerating it only if the bounded retry cache missed.
  const encryptedBytes = staged && !retainEncryptedBytes
    ? null
    : (staged ? deps.blobRetryCache?.get(mutation, vaultId) : null)
      ?? await transfer.run("encrypt", () => deps.syncCryptoContext.encryptBlob(bytes, { blobId }));

  if (!staged && encryptedBytes) {
    try {
      const beforeRequest = () => deps.assertUploadAllowed?.(path);
      beforeRequest();
      await deps.blobClient.uploadBlob(vaultId, blobId, encryptedBytes, transfer, beforeRequest);
    } catch (error) {
      if (isQuotaExceededUploadError(error)) {
        return { kind: "quota" };
      }
      if (isFileTooLargeUploadError(error)) {
        return { kind: "tooLarge", size: encryptedBytes.byteLength };
      }

      throw error;
    }
    deps.remotelyStagedBlobIds.add(blobId);
  }

  if (retainEncryptedBytes && encryptedBytes) {
    deps.blobRetryCache?.put(mutation, vaultId, encryptedBytes);
  }

  return { kind: "staged", encryptedBytes: retainEncryptedBytes ? encryptedBytes : null };
}

function isQuotaExceededUploadError(error: unknown): boolean {
  return (
    error instanceof SyncBlobUploadError &&
    error.status === 413 &&
    error.code === "quota_exceeded"
  );
}

function isFileTooLargeUploadError(error: unknown): boolean {
  return (
    error instanceof SyncBlobUploadError &&
    error.status === 413 &&
    error.code !== "quota_exceeded"
  );
}
