import { describe, expect, onTestFinished, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { decryptSyncBlob, decryptSyncMetadata } from "../../crypto/crypto";
import type { SyncRealtimeSession } from "../../realtime-contracts";
import { SyncBlobClient } from "../../remote/transfer/blob-client";
import { SyncRealtimeClient } from "../../remote/realtime/client";
import { applyLocalState, applyRemoteState } from "../../test-support/entries";
import { queueMutation, syncedEntry } from "../../test-support/fixtures/sync";
import { RecoveryPendingDependenciesError } from "../../errors";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";
import type { SyncStore } from "../../store/ports";
import { testSession } from "../../test-support/remote/realtime-session";
import { testPlatform } from "../../test-support/platform";
import { createSyncRuntime } from "../host";
import { createPushSession, staleRevision } from "./helpers";
import {
  createCommit,
  createVaultAdapter,
  encryptedBlobs,
  hashText,
  remoteCommit,
  seedPendingEdit,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../../test-support/scenarios/pull";

async function syncOnce(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  blobs: Record<string, string>,
  session: SyncRealtimeSession,
) {
  const downloads = await encryptedBlobs(blobs);
  const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
  const upload = vi.spyOn(SyncBlobClient.prototype, "uploadBlob").mockResolvedValue(undefined);
  const download = vi
    .spyOn(SyncBlobClient.prototype, "downloadBlob")
    .mockImplementation(downloads.downloadBlob);
  onTestFinished(() => {
    open.mockRestore();
    upload.mockRestore();
    download.mockRestore();
  });
  const errors: unknown[] = [];
  const rollback = vi.fn();
  const runtime = createSyncRuntime(
    testPlatform({
      vaultAdapter: {
        ...vault,
        listFiles: async () =>
          Array.from(vault.files, ([path, bytes]) => ({
            path,
            size: bytes.byteLength,
            mtime: 1,
            readBytes: () => vault.readBytes(path),
          })),
      },
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      onSyncError: (error) => {
        errors.push(error);
      },
      notifyRollbackDetected: rollback,
    }),
  );
  onTestFinished(() => runtime.dispose());
  runtime.setStore(store);
  await runtime.startAutoSync();
  await runtime.syncNow();
  return { runtime, errors, rollback, download, upload };
}

// The ordinary pull is already caught up. Only a targeted request can see
// the revision that the server rejected the local edit against.
async function syncStale(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  blobs: Record<string, string>,
  commit: SyncRealtimeSession["commitMutation"],
  targeted: SyncRealtimeSession["listEntryStates"],
) {
  const session = createPushSession(commit);
  const requests = vi.fn(targeted);
  session.listEntryStates = async (request) =>
    request.entryIds
      ? requests(request)
      : { targetCursor: request.sinceCursor, totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
  return { ...(await syncOnce(store, vault, blobs, { ...session, serverCursor: 100 })), requests };
}

// Authentication binds the ciphertext to a revision, but a server can replay it.
it("reports an authenticated rollback without overwriting the current file", async ({ store }) => {
  const path = "Folder/note.md";
  const hash = await hashText("current");
  await store.setCursor(4);
  await store.upsertEntry(syncedEntry({ entryId: "note", path, revision: 5, blobId: "current", hash }));
  const vault = createVaultAdapter({ [path]: "current" });
  const replay = await remoteCommit({
    cursor: 5,
    entryId: "note",
    revision: 2,
    blobId: "old",
    path,
    text: "old",
  });
  const { rollback, errors, download } = await syncOnce(
    store,
    vault,
    { old: "old" },
    testSession({
      listEntryStates: (request) =>
        singlePageSession(5, request.sinceCursor < 5 ? [replay] : []).listEntryStates(request),
      serverCursor: 5,
    }),
  );
  expect(errors).toEqual([]);
  expect(rollback).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      entryId: "note",
      localRevision: 5,
      remoteRevision: 2,
    }),
  );
  expect(download).not.toHaveBeenCalled();
  expect(vault.writes).toEqual([]);
  expect(vault.text(path)).toBe("current");
  expect(await store.getEntryById("note")).toMatchObject({ revision: 5, hash });
});

describe("stale revisions through the live sync session", () => {
  it.for(["merge", "conflict"] as const)("preserves encrypted edits on %s", async (kind, { store }) => {
    const base = "Title\n\noriginal line\n";
    const local = "Title\n\nlocal line\n";
    const remote =
      kind === "merge" ? "Remote title\n\noriginal line\n" : "Title\n\nconflicting remote line\n";
    const vault = createVaultAdapter({ "note.md": local, "other.md": "keep me" });
    await seedPendingEdit(store, base, await hashText(local), {
      entryId: "note",
      path: "note.md",
      baseBlobId: "base",
      localBlobId: "local",
      createdAt: 1,
    });
    await store.setCursor(100);
    const change = await remoteCommit({
      cursor: 90,
      entryId: "note",
      revision: 3,
      blobId: "remote",
      path: "note.md",
      text: remote,
    });
    const commit = vi.fn<SyncRealtimeSession["commitMutation"]>(async (mutation) => {
      if (mutation.baseRevision === 2) throw staleRevision(3, 2);
      return { cursor: 102, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const { requests, errors, upload } = await syncStale(
      store,
      vault,
      { remote },
      commit,
      singlePageSession(101, [change]).listEntryStates,
    );
    expect(errors).toEqual([]);
    expect(requests).toHaveBeenCalledExactlyOnceWith({
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 100,
      entryIds: ["note"],
    });
    expect(await store.getDirtyEntryMutation("note")).toBeNull();
    if (kind === "merge") {
      const merged = "Remote title\n\nlocal line\n";
      expect(vault.text("note.md")).toBe(merged);
      expect(commit).toHaveBeenCalledTimes(2);
      const pending = commit.mock.calls[1]![0];
      const [, blobId, ciphertext] = upload.mock.lastCall!;
      expect(blobId).toBe(pending.blobId);
      const plaintext = await decryptSyncBlob(TEST_VAULT_KEY, ciphertext, { blobId });
      expect(new TextDecoder().decode(plaintext)).toBe(merged);
      expect(pending).toMatchObject({ baseRevision: 3, entryId: "note" });
      expect(
        await decryptSyncMetadata(TEST_VAULT_KEY, pending.encryptedMetadata, {
          entryId: "note",
          revision: 4,
          op: "upsert",
          blobId: pending.blobId,
        }),
      ).toMatchObject({ path: "note.md", hash: await hashText(merged) });
    } else {
      expect(vault.text("note.md")).toBe(remote);
      expect(vault.conflictPaths()).toHaveLength(1);
      expect(vault.text(vault.conflictPaths()[0]!)).toBe(local);
      expect(commit).toHaveBeenCalledOnce();
    }
    expect(await store.getCursor()).toBe(100);
    expect(vault.text("other.md")).toBe("keep me");
  });

  it("reports an older recovery snapshot and keeps the local edit queued", async ({ store }) => {
    const vault = createVaultAdapter({ "note.md": "local" });
    await seedPendingEdit(store, "base", await hashText("local"), {
      entryId: "note",
      path: "note.md",
      baseBlobId: "base",
      localBlobId: "local",
      createdAt: 1,
    });
    await store.setCursor(100);
    const pending = await store.getDirtyEntryMutation("note");
    const { errors } = await syncStale(
      store,
      vault,
      {},
      async () => {
        throw staleRevision(3, 2);
      },
      singlePageSession(99, []).listEntryStates,
    );
    expect(errors).toEqual([expect.objectContaining({ code: "cursor_ahead_of_server" })]);
    expect(await store.getDirtyEntryMutation("note")).toEqual(pending);
    expect(await store.getCursor()).toBe(100);
    expect(vault.writes).toEqual([]);
    expect(vault.text("note.md")).toBe("local");
  });

  it.for(["rename", "restore"] as const)(
    "publishes a pending %s before retrying its dependent stale delete",
    async (kind, { store }) => {
      const path = ".obsidian/graph.json";
      const local = '{"version":"local"}';
      const remote = '{"version":"remote"}';
      const hash = await hashText(local);
      const vault = createVaultAdapter({ [path]: local });
      await applyRemoteState(store, {
        entryId: "old",
        path: null,
        revision: 1,
        blobId: "base",
        hash: await hashText("base"),
        deleted: false,
        updatedAt: 1,
      });
      await queueMutation(store, {
        entryId: "old",
        mutationId: "stale-delete",
        op: "delete",
        baseRevision: 1,
        blobId: null,
        hash: null,
        path,
        createdAt: 1,
      });
      await store.setCursor(100);
      const recovered = await remoteCommit({
        cursor: 90,
        entryId: "old",
        revision: 2,
        blobId: "remote",
        path,
        text: remote,
      });
      const deleted = kind === "restore";
      const previous = deleted ? path : ".obsidian/appearance.json";
      let owner = await remoteCommit({
        cursor: 95,
        entryId: "owner",
        revision: 1,
        blobId: deleted ? null : "base",
        path: previous,
        op: deleted ? "delete" : "upsert",
        hash: await hashText("base"),
      });
      const committed: string[] = [];
      const { runtime, errors } = await syncStale(
        store,
        vault,
        { remote },
        async (mutation) => {
          committed.push(mutation.entryId);
          if (mutation.entryId === "old") throw staleRevision(2, 1);
          owner = createCommit({ ...mutation, revision: 2, cursor: 101 });
          return { cursor: 101, entryId: mutation.entryId, revision: 2 };
        },
        async (request) => {
          // The edit arrives after the stale push, before recovery discovers the owner.
          if (request.entryIds?.[0] === "old" && !(await store.getEntryById("owner"))) {
            await store.upsertEntry(
              syncedEntry({ entryId: "owner", path, blobId: "base", hash, revision: 1 }),
            );
            await applyRemoteState(store, {
              entryId: "owner",
              path: previous,
              revision: 1,
              deleted,
              blobId: deleted ? null : "base",
              hash: deleted ? null : await hashText("base"),
              updatedAt: 95,
            });
            await applyLocalState(store, {
              entryId: "owner",
              path,
              blobId: "local",
              hash,
              deleted: false,
              updatedAt: 101,
              localMtime: null,
              localSize: null,
            });
            await queueMutation(store, {
              entryId: "owner",
              mutationId: "edit",
              baseRevision: 1,
              blobId: "local",
              hash,
              path,
              createdAt: 101,
            });
          }
          return singlePageSession(owner.revision === 1 ? 100 : 101, [
            request.entryIds?.[0] === "old" ? recovered : owner,
          ]).listEntryStates(request);
        },
      );
      expect(errors).toEqual([
        expect.objectContaining({ name: RecoveryPendingDependenciesError.name, entryIds: ["owner"] }),
      ]);
      expect(await store.getDirtyEntryMutation("old")).toMatchObject({ mutationId: "stale-delete" });
      expect(await store.getDirtyEntryMutation("owner")).toMatchObject({ mutationId: "edit" });
      expect(await store.getCursor()).toBe(100);
      await runtime.syncNow();
      expect(committed).toEqual(["old", "owner", "old"]);
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(vault.text(path)).toBe(local);
      expect(vault.writes).toEqual([]);
    },
  );
});
