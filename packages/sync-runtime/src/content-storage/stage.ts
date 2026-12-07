import type { CachedSyncBlobRow } from "../store/records";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import { SyncBlobUploadError, type SyncBlobClient } from "../remote/transfer/blob-client";
import { preparePayload, uploadSource, type PayloadDeps } from "./payload";
import { fileSizes, uploadWorkingBytes } from "./sizes";
import type { PushBlobRetryCache } from "./retry-cache";

export interface UploadDeps extends PayloadDeps {
  diagnostics?: SyncDiagnostics;
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  assertUploadAllowed(path: string): void;
  blobRetryCache: PushBlobRetryCache;
}

interface UploadRequest {
  vaultId: string;
  blobId: string;
  encryptedMetadata: string;
  path: string;
  plaintextBytes: number | null;
  expectedHash: string;
  maxStoredBytes: number;
}

// Rust controls verification, upload and retention. Keep the actual byte
// buffers under the host reservation until Rust releases this file.
export async function reserveContentUpload(deps: UploadDeps, request: UploadRequest) {
  const { vaultId, blobId, path, plaintextBytes, expectedHash, maxStoredBytes } = request;
  const source = await uploadSource(deps, plaintextBytes);
  const workingBytes = uploadWorkingBytes(source.sizes ?? fileSizes(0), source.kind);
  const transfer = new FileTransferLog(deps.diagnostics, "upload", path, plaintextBytes);
  const reservation = await deps.contentRuntime.reserve(workingBytes);
  let bytes: Uint8Array | null = null;

  return {
    transfer,
    cached() {
      bytes = deps.blobRetryCache.get(request, vaultId);
      return bytes !== null;
    },
    async verify(encrypt: boolean) {
      const payload = await preparePayload(deps, source, {
        path, blobId, expectedHash, maxStoredBytes, transfer, reservation,
        encryption: encrypt ? { kind: "encrypt" } : { kind: "reuse", ciphertext: bytes },
      });
      if (payload.kind !== "verified") return payload;
      bytes = payload.encryptedBytes;
      return { kind: "ready" } as const;
    },
    async upload() {
      if (!bytes) throw new Error("Upload needs a verified encrypted payload.");
      const beforeRequest = () => deps.assertUploadAllowed(path);
      try {
        beforeRequest();
        await deps.blobClient.uploadBlob(vaultId, blobId, bytes, transfer, beforeRequest);
        return { kind: "ready" } as const;
      } catch (error) {
        if (!(error instanceof SyncBlobUploadError) || error.status !== 413) throw error;
        return error.code === "quota_exceeded"
          ? { kind: "quota" } as const
          : { kind: "tooLarge", storedBytes: bytes.byteLength } as const;
      }
    },
    finish(retain: boolean) {
      if (!retain) bytes = null;
      if (bytes) deps.blobRetryCache.put(request, vaultId, bytes);
    },
    mergeBase(refEntryId: string, cachedAt: number): CachedSyncBlobRow | null {
      return bytes && { blobId, hash: expectedHash, encryptedBytes: bytes, role: "remote", refEntryId, cachedAt };
    },
    release() {
      bytes = null;
      reservation.release();
    },
  };
}
