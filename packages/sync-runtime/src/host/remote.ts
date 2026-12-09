import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { VaultIO } from "./files";

export type BlobFetch = ReturnType<typeof remoteHosts>["config"]["blobs"];
export type ConfigIO = ReturnType<typeof remoteHosts>["config"];
export type HistoryIO = ReturnType<typeof remoteHosts>["history"];

export function remoteHosts(deps: SyncContentRuntimeDeps & {
  blobClient: SyncBlobClient;
  getSyncToken(): Promise<{ vaultId: string }>;
}, { keys, writes }: VaultIO) {
  const blobs = {
    authorize: async () => (await deps.getSyncToken()).vaultId,
    download: (vaultId: string, blobId: string) => deps.blobClient.downloadBlob(vaultId, blobId),
    hash: (bytes: Uint8Array) => deps.contentRuntime.hashAndReturnBytes(bytes),
  };
  return {
    config: {
      ...keys, blobs,
      suppress: (path: string) => writes.suppress([path]),
      remove: writes.remove,
      create: (path: string, bytes: Uint8Array) => writes.create(path, bytes, crypto.randomUUID()),
      write: writes.write,
    },
    history: {
      ...keys, blobs,
      text(bytes: Uint8Array) {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          return null;
        }
      },
    },
  };
}
