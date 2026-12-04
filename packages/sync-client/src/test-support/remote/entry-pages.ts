import { hashBytes } from "../../sync/content/content";
import { testSession } from "../remote/realtime-session";
import type { SyncMetadataCryptoContext } from "../../sync/crypto/crypto";
import type { ListEntryStatesResponse } from "../../sync/remote/changes";
import type { SyncRealtimeSession } from "../../sync/remote/realtime/protocol";
import { encryptTestMetadata } from "../fixtures/sync";
import { hashText, encryptedBlobs } from "./blob-client";

type TestChangePage = { cursor: number; hasMore: boolean; commits: ReturnType<typeof createCommit>[] };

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
