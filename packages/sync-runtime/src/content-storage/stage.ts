import type { CachedSyncBlobRow } from "../store/records";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import { SyncBlobUploadError, type SyncBlobClient } from "../remote/transfer/blob-client";
import { preparePayload, uploadSource, type ChangedContent, type EncryptionPlan, type PayloadDeps } from "./payload";
import { fileSizes, uploadWorkingBytes, type FileTooLarge } from "./sizes";
import type { PushBlobRetryCache } from "./retry-cache";

export interface StageContentDeps extends PayloadDeps {
  diagnostics?: SyncDiagnostics;
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  assertUploadAllowed?: (path: string) => void;
  remotelyStagedBlobIds: Set<string>;
  blobRetryCache?: PushBlobRetryCache;
}

interface UploadRequest {
  vaultId: string;
  blobId: string;
  encryptedMetadata: string;
  path: string;
  plaintextBytes: number | null;
  expectedHash: string;
  maxStoredBytes: number;
  reuseBase: boolean;
  retainCiphertext: boolean;
}

function planEncryption(
  deps: StageContentDeps, request: UploadRequest, uploaded: boolean,
): EncryptionPlan {
  if (!uploaded) return { kind: "encrypt" };
  if (!request.retainCiphertext) return { kind: "reuse", ciphertext: null };
  const ciphertext = deps.blobRetryCache?.get(request, request.vaultId);
  return ciphertext ? { kind: "reuse", ciphertext } : { kind: "encrypt" };
}

/** The batch owns this reservation until the store finishes accepting the commit. */
export interface StagedUpload {
  kind: "staged";
  transfer: FileTransferLog;
  mergeBase(entryId: string, cachedAt: number): CachedSyncBlobRow | null;
  release(): void;
}

type StageResult =
  | ChangedContent
  | FileTooLarge
  | { kind: "quota" }
  | StagedUpload;

/** Admit before the caller watches local state. Keep the reservation through commit. */
export async function reserveContentUpload(deps: StageContentDeps, request: UploadRequest) {
  const { vaultId, blobId, path, plaintextBytes, expectedHash, maxStoredBytes, retainCiphertext } = request;
  const source = await uploadSource(deps, plaintextBytes);
  // Unknown lengths reserve the minimum envelope cost until the actual read.
  const workingBytes = uploadWorkingBytes(source.sizes ?? fileSizes(0), source.kind);
  const reservation = await deps.contentRuntime.reserve(workingBytes);
  let retained: Uint8Array | null = null;

  function mergeBase(refEntryId: string, cachedAt: number): CachedSyncBlobRow | null {
    return retained && { blobId, hash: expectedHash, encryptedBytes: retained, role: "remote", refEntryId, cachedAt };
  }

  function release() {
    retained = null;
    reservation.release();
  }

  const alreadyUploaded = () => request.reuseBase || deps.remotelyStagedBlobIds.has(blobId);

  async function stage(): Promise<StageResult> {
    const transfer = new FileTransferLog(deps.diagnostics, "upload", path, plaintextBytes);
    // Even a retry must verify the current file before committing the queued hash.
    const payload = await preparePayload(deps, source, {
      path, blobId, expectedHash, maxStoredBytes, transfer, reservation,
      encryption: planEncryption(deps, request, alreadyUploaded()),
    });
    if (payload.kind !== "verified") return payload;

    const { encryptedBytes } = payload;
    if (!alreadyUploaded()) {
      if (!encryptedBytes) throw new Error("Upload needs a verified encrypted payload.");
      const beforeRequest = () => deps.assertUploadAllowed?.(path);
      try {
        beforeRequest();
        await deps.blobClient.uploadBlob(vaultId, blobId, encryptedBytes, transfer, beforeRequest);
      } catch (error) {
        if (!(error instanceof SyncBlobUploadError) || error.status !== 413) throw error;
        return error.code === "quota_exceeded"
          ? { kind: "quota" }
          : { kind: "tooLarge", storedBytes: encryptedBytes.byteLength };
      }
      deps.remotelyStagedBlobIds.add(blobId);
    }
    if (retainCiphertext && encryptedBytes) {
      retained = encryptedBytes;
      deps.blobRetryCache?.put(request, vaultId, encryptedBytes);
    }
    return { kind: "staged", transfer, mergeBase, release };
  }

  return { stage, release };
}
