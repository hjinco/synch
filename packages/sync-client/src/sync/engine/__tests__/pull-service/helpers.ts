import {
  createBlobClient,
  encryptedBlobs,
  encryptTestBlob,
  hashText,
} from "../../../../test-support/blob-client";
import { createTestContentRuntime } from "../../../../test-support/content-runtime";
import { testSession } from "../../../../test-support/realtime-session";
import {
  createToken,
  encryptTestMetadata,
  queueMutation,
  syncedEntry,
  TEST_VAULT_KEY,
} from "../../../../test-support/sync-fixtures";
import { hashBytes } from "../../../core/content";
import type { SyncMetadataCryptoContext } from "../../../core/crypto";
import type { ListEntryStatesResponse } from "../../../remote/changes";
import type { SyncRealtimeSession } from "../../../remote/realtime-client";
import type { SyncStore } from "../../../store/store";
import type { SyncEventGateLike } from "../../event-gate";
import type { PullOnceResult } from "../../pull-service";
import { SyncPullService, type SyncPullServiceDeps } from "../../pull-service";

type TestChangePage = { cursor: number; hasMore: boolean; commits: ReturnType<typeof createCommit>[] };

export type PullConflictSummary = {
  entryId: string;
  reason: "local_pending_mutation" | "remote_path_collision";
  originalPath: string;
  conflictPath: string | null;
};

export function createCommit(
  overrides: Partial<{
    cursor: number;
    entryId: string;
    op: "upsert" | "delete";
    revision: number;
    baseRevision: number;
    blobId: string | null;
    blobSize: number | null;
    encryptedMetadata: string;
    committedAt: number;
  }> = {},
) {
  return {
    cursor: overrides.cursor ?? 1,
    entryId: overrides.entryId ?? "entry-1",
    op: overrides.op ?? "upsert",
    revision: overrides.revision ?? 1,
    baseRevision: overrides.baseRevision ?? 0,
    blobId: overrides.blobId ?? null,
    ...(overrides.blobSize === undefined ? {} : { blobSize: overrides.blobSize }),
    encryptedMetadata: overrides.encryptedMetadata ?? JSON.stringify({ path: "Folder/file.md" }),
    committedAt: overrides.committedAt ?? overrides.cursor ?? 1,
    committedByUserId: "user-1",
    committedByLocalVaultId: "local-vault-1",
  };
}

export function encryptRemoteMetadata({
  deleted,
  ...file
}: Omit<SyncMetadataCryptoContext, "op"> & { deleted?: boolean; path: string; hash?: string }) {
  return encryptTestMetadata({ ...file, op: deleted ? "delete" : "upsert" });
}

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

export function createRealtimeSession(input: { pages: Array<TestChangePage | Error> }): SyncRealtimeSession {
  let pageIndex = 0;

  return testSession({
    async listEntryStates(): Promise<ListEntryStatesResponse> {
      const page = input.pages[pageIndex];
      pageIndex += 1;
      if (!page) {
        throw new Error("unexpected extra listEntryStates call");
      }
      if (page instanceof Error) {
        throw page;
      }

      const latestByEntry = new Map<string, (typeof page.commits)[number]>();
      for (const commit of page.commits) {
        latestByEntry.set(commit.entryId, commit);
      }
      const entries = [...latestByEntry.values()];
      const lastEntry = entries[entries.length - 1];

      return {
        targetCursor: page.cursor,
        totalEntries: input.pages.reduce(
          (total, changePage) => (changePage instanceof Error ? total : total + changePage.commits.length),
          0,
        ),
        hasMore: page.hasMore,
        nextAfter: page.hasMore
          ? lastEntry
            ? { updatedSeq: lastEntry.cursor, entryId: lastEntry.entryId }
            : null
          : null,
        entries: entries.map((commit) => ({
          entryId: commit.entryId,
          revision: commit.revision,
          blobId: commit.blobId,
          blobSize: commit.blobSize,
          encryptedMetadata: commit.encryptedMetadata,
          deleted: commit.op === "delete",
          updatedSeq: commit.cursor,
          updatedAt: commit.committedAt,
        })),
      };
    },
  });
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

export function createVaultAdapter(initialFiles: Record<string, string | Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([path, value]) => [
      path,
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    ]),
  );
  const directories = new Set<string>();
  const renames: Array<{ oldPath: string; newPath: string }> = [];
  const removes: string[] = [];
  const writes: string[] = [];

  return {
    files,
    renames,
    removes,
    writes,
    conflictPaths() {
      return [...files.keys()].filter((path) => path.includes(".sync-conflict-"));
    },
    text(path: string): string | null {
      const bytes = files.get(path);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    bytes(path: string): Uint8Array | null {
      return files.get(path) ?? null;
    },
    async exists(path: string): Promise<boolean> {
      return files.has(path) || directories.has(path);
    },
    async statKind(path: string): Promise<"file" | "folder" | null> {
      if (files.has(path)) return "file";
      return directories.has(path) ? "folder" : null;
    },
    async mkdir(path: string): Promise<void> {
      directories.add(path);
    },
    async readBytes(path: string): Promise<Uint8Array> {
      const bytes = files.get(path);
      if (!bytes) {
        throw new Error(`missing file fixture for ${path}`);
      }

      return bytes;
    },
    async getFileSize(path: string): Promise<number> {
      const bytes = files.get(path);
      if (!bytes) {
        throw new Error(`missing file fixture for ${path}`);
      }

      return bytes.byteLength;
    },
    async writeText(path: string, content: string): Promise<void> {
      writes.push(path);
      files.set(path, new TextEncoder().encode(content));
    },
    async writeBinary(path: string, content: Uint8Array): Promise<void> {
      writes.push(path);
      files.set(path, content);
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      const bytes = files.get(oldPath);
      if (!bytes) {
        throw new Error(`missing file fixture for ${oldPath}`);
      }

      renames.push({ oldPath, newPath });
      files.delete(oldPath);
      files.set(newPath, bytes);
    },
    async remove(path: string): Promise<void> {
      removes.push(path);
      files.delete(path);
      directories.delete(path);
    },
  };
}

export function createPullService(
  store: NonNullable<ReturnType<SyncPullServiceDeps["getSyncStore"]>>,
  vaultAdapter: SyncPullServiceDeps["vaultAdapter"],
  options: Partial<Omit<SyncPullServiceDeps, "vaultAdapter">> = {},
) {
  return new SyncPullService({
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

type RemoteChange = Omit<NonNullable<Parameters<typeof createCommit>[0]>, "encryptedMetadata"> & {
  entryId: string;
  path: string;
} & ({ hash?: string; text?: never } | { text: string; hash?: never });

export async function remotePage(cursor: number, changes: RemoteChange[]) {
  return remotePages([{ cursor, changes }]);
}

export async function remoteCommit({
  path,
  hash,
  text,
  entryId,
  revision = 1,
  blobId = null,
  op = "upsert",
  ...commit
}: RemoteChange) {
  const encryptedMetadata = await encryptRemoteMetadata({
    entryId,
    revision,
    blobId,
    path,
    deleted: op === "delete",
    hash: text === undefined ? hash : await hashText(text),
  });
  return createCommit({ ...commit, entryId, revision, blobId, op, encryptedMetadata });
}

export function singlePageSession(cursor: number, commits: TestChangePage["commits"]) {
  return createRealtimeSession({ pages: [{ cursor, hasMore: false, commits }] });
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
  hashText,
} from "../../../../test-support/blob-client";

type DownloadableChange = Omit<RemoteChange, "text" | "hash" | "blobId"> & {
  blobId: string;
  body: string | Uint8Array;
  hash?: string;
};

export async function servePage(cursor: number, files: DownloadableChange[]) {
  const blobs: Record<string, string | Uint8Array> = {};
  const changes: RemoteChange[] = [];
  for (const { body, hash, ...change } of files) {
    blobs[change.blobId] = body;
    changes.push({
      ...change,
      hash: hash ?? (typeof body === "string" ? await hashText(body) : await hashBytes(body)),
    });
  }
  return { session: await remotePage(cursor, changes), blobClient: await encryptedBlobs(blobs) };
}

export async function remotePages(pages: { cursor: number; changes: RemoteChange[] }[]) {
  const result: TestChangePage[] = [];
  for (const [index, { cursor, changes }] of pages.entries()) {
    const commits = [];
    for (const change of changes) commits.push(await remoteCommit({ cursor, ...change }));
    result.push({ cursor, hasMore: index < pages.length - 1, commits });
  }
  return createRealtimeSession({ pages: result });
}
