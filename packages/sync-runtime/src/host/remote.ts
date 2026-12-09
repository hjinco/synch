import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess } from "../vault/ports";
import { vaultWrites } from "./files";
import { keySource } from "../crypto/web-crypto";

export type BlobFetch = ReturnType<typeof blobFetch>;
export type ConfigIO = ReturnType<typeof configIO>;

/** Downloads blobs of the authorized vault. Rust decrypts and verifies them. */
export function blobFetch(deps: SyncContentRuntimeDeps & {
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  getSyncToken(): Promise<{ vaultId: string }>;
}) {
  return {
    authorize: async () => (await deps.getSyncToken()).vaultId,
    download: (vaultId: string, blobId: string) => deps.blobClient.downloadBlob(vaultId, blobId),
    hash: (bytes: Uint8Array) => deps.contentRuntime.hashAndReturnBytes(bytes),
  };
}

export function configIO(deps: SyncContentRuntimeDeps & {
  vaultAdapter: SyncVaultAccess;
  eventGate: Pick<SyncEventGateLike, "holdPaths">;
  blobClient: SyncBlobClient;
  getSyncToken(): Promise<{ vaultId: string }>;
  getRemoteVaultKey(): Uint8Array;
}) {
  const writes = vaultWrites(deps.vaultAdapter, deps.eventGate);
  return {
    blobs: blobFetch(deps),
    ...keySource(deps),
    suppress: (path: string) => writes.suppress([path]),
    remove: writes.remove,
    create: (path: string, bytes: Uint8Array) => writes.create(path, bytes, crypto.randomUUID()),
    write: writes.write,
  };
}
