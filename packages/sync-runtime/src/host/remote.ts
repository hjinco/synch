import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import { entryStore } from "../state/coordination";
import type { SyncStore } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess } from "../vault/ports";
import { vaultWrites } from "./files";
import { operationKeys } from "./keys";

export interface RuntimeIO {
  rules(): string;
  begin(kind: "pull" | "push" | "local"): {
    report(progress: import("../diagnostics/types").SyncOperationProgress): Promise<void>;
    finish(): Promise<void>;
  };
  scanning(active: boolean): void;
  prepareScan(): import("./local").ScanWork;
  journal(): import("./journal").Journal | undefined;
  changed(): Error;
  config(): ConfigIO;
  requestPull(): void;
}

export type BlobFetch = ReturnType<typeof blobFetch>;
export type ConfigIO = ReturnType<typeof configIO>;

/** Downloads blobs of the authorized vault. Rust decrypts and verifies them. */
export function blobFetch(deps: SyncContentRuntimeDeps & {
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  getSyncToken(): Promise<{ vaultId: string }>;
}) {
  return {
    async download(blobId: string) {
      const { vaultId } = await deps.getSyncToken();
      return await deps.blobClient.downloadBlob(vaultId, blobId);
    },
    hash: (bytes: Uint8Array) => deps.contentRuntime.hashAndReturnBytes(bytes),
  };
}

export function configIO(store: SyncStore, rules: () => string, deps: SyncContentRuntimeDeps & {
  vaultAdapter: SyncVaultAccess;
  eventGate: Pick<SyncEventGateLike, "holdPaths">;
  blobClient: SyncBlobClient;
  getSyncToken(): Promise<{ vaultId: string }>;
  getRemoteVaultKey(): Uint8Array;
}) {
  let vaultId: Promise<{ vaultId: string }> | undefined;
  const writes = vaultWrites(deps.vaultAdapter, deps.eventGate);
  return {
    ...entryStore(store), rules,
    // One token per restore, as before.
    blobs: blobFetch({ ...deps, getSyncToken: () => vaultId ??= deps.getSyncToken() }),
    cipher: operationKeys(() => deps.getRemoteVaultKey()).cipher,
    suppress: (path: string) => writes.suppress([path]),
    remove: writes.remove,
    create: (path: string, bytes: Uint8Array) => writes.create(path, bytes, crypto.randomUUID()),
    write: writes.write,
  };
}
