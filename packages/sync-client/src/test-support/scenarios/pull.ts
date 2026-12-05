import { SyncEngine } from "@synch/sync-engine";
export { createVaultAdapter } from "../memory/recording-vault";
export { createCommit, createRealtimeSession, encryptRemoteMetadata, remoteCommit, remotePage, remotePages, servePage, singlePageSession } from "../remote/entry-pages";
import { createTestContentRuntime } from "../fixtures/content-runtime";
import { createBlobClient, encryptTestBlob } from "../remote/blob-client";

import { hashBytes } from "../../sync/content/content";
import { createToken, queueMutation, syncedEntry, TEST_VAULT_KEY } from "../fixtures/sync";



import type { PullOnceResult } from "../../sync/pull/pipeline";
import { SyncPullService, type SyncPullServiceDeps } from "../../sync/pull/pipeline";
import type { SyncStore } from "../../sync/store/ports";
import type { SyncEventGateLike } from "../../sync/vault/event-gate";

export type PullConflictSummary = {
  entryId: string;
  reason: "local_pending_mutation" | "remote_path_collision";
  originalPath: string;
  conflictPath: string | null;
};

export async function ignoreProgress(): Promise<void> {}

export async function arrangePendingUpsertWithCachedBase(
  store: SyncStore,
  input: {
    entryId: string;
    path: string;
    baseRevision: number;
    baseBlobId: string;
    baseHash: string;
    baseBytes: Uint8Array;
    localBlobId: string;
    localHash: string;
    createdAt: number;
    mutationId?: string;
  },
): Promise<void> {
  const { path, entryId, baseRevision, baseBlobId, baseHash, baseBytes, localBlobId, localHash, createdAt } =
    input;
  await store.upsertEntry(
    syncedEntry({ entryId, path, revision: baseRevision, blobId: baseBlobId, hash: baseHash }),
  );
  await store.putBlob({
    blobId: baseBlobId,
    hash: baseHash,
    encryptedBytes: await encryptTestBlob(baseBlobId, baseBytes),
    role: "base",
    refEntryId: entryId,
    cachedAt: 1,
  });
  await store.applyLocalState({
    entryId,
    path,
    blobId: localBlobId,
    hash: localHash,
    deleted: false,
    updatedAt: 2,
    localMtime: null,
    localSize: null,
  });
  await queueMutation(
    store,
    {
      entryId,
      path,
      baseRevision,
      baseBlobId,
      baseHash,
      blobId: localBlobId,
      hash: localHash,
      createdAt,
      mutationId: input.mutationId ?? `mutation-${entryId}`,
    },
    { requireBaseBlob: true },
  );
}

export function createEventGate(calls: string[][]): SyncEventGateLike {
  return {
    isSuppressed(): boolean {
      return false;
    },
    async suppressPaths(paths, action) {
      calls.push(paths.filter((path): path is string => typeof path === "string"));
      return await action();
    },
  };
}

export function createPullService(
  store: NonNullable<ReturnType<SyncPullServiceDeps["getSyncStore"]>>,
  vaultAdapter: SyncPullServiceDeps["vaultAdapter"],
  options: Partial<Omit<SyncPullServiceDeps, "vaultAdapter">> = {},
) {
  return new SyncPullService({
    engine: new SyncEngine(),
    vaultAdapter,
    getSyncStore: () => store,
    contentRuntime: options.contentRuntime ?? createTestContentRuntime(),
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    getSyncToken: async () => createToken(),
    blobClient: createBlobClient({}),
    onProgress: ignoreProgress,
    ...options,
  });
}

export const conflictTimestamp = () => new Date(2026, 3, 22, 10, 11, 12).getTime();

export function collectConflicts(conflicts: PullConflictSummary[]) {
  return ({ entryId, reason, originalPath, conflictPath }: PullConflictSummary) => {
    conflicts.push({ entryId, reason, originalPath, conflictPath });
  };
}

export { createToken, TEST_VAULT_KEY };

export function pullResult(changes: Partial<PullOnceResult> = {}): PullOnceResult {
  return { cursor: 0, entriesApplied: 0, filesWritten: 0, filesDeleted: 0, conflictsCreated: 0, ...changes };
}

export async function seedPendingEdit(
  store: SyncStore,
  base: string | Uint8Array,
  localHash: string,
  overrides: Partial<Parameters<typeof arrangePendingUpsertWithCachedBase>[1]> = {},
) {
  const baseBytes = typeof base === "string" ? new TextEncoder().encode(base) : base;
  await arrangePendingUpsertWithCachedBase(store, {
    entryId: "entry-note",
    path: "Folder/note.md",
    baseRevision: 2,
    baseBlobId: "blob-base",
    localBlobId: "blob-local",
    baseBytes,
    baseHash: await hashBytes(baseBytes),
    localHash,
    createdAt: 3,
    ...overrides,
  });
}

export {
  createBlobClient,
  encryptedBlobs,
  encryptTestBlob,
  hashText
} from "../remote/blob-client";
