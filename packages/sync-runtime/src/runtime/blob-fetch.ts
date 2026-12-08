import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { BlobFetch } from "../wasm/operation-ports";

/** Downloads blobs of the authorized vault. Rust decrypts and verifies them. */
export function blobFetch(deps: SyncContentRuntimeDeps & {
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  getSyncToken(): Promise<{ vaultId: string }>;
}): BlobFetch {
  return {
    async download(blobId) {
      const { vaultId } = await deps.getSyncToken();
      return await deps.blobClient.downloadBlob(vaultId, blobId);
    },
    hash: bytes => deps.contentRuntime.hashAndReturnBytes(bytes),
  };
}
