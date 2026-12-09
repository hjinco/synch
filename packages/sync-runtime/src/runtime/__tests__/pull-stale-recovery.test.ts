import type { TestCommit } from "./helpers";
import { describe, expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { decryptSyncBlob, decryptSyncMetadata } from "../../test-support/crypto";
import type { SyncRealtimeSession } from "../../test-support/remote/session-contracts";
import { applyLocalState, applyRemoteState, getLocalStateById, getRemoteStateById } from "../../test-support/entries";
import { queueMutation, syncedEntry } from "../../test-support/fixtures/sync";
import { RecoveryPendingDependenciesError } from "../../errors";
import type { SyncStore } from "../../store/ports";
import { syncOnce, syncPage } from "./sync-session";
import { createPushSession, staleRevision } from "./helpers";
import {
  createCommit,
  createVaultAdapter,
  hashText,
  remoteCommit,
  seedPendingEdit,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../../test-support/scenarios/pull";

async function pendingNote(store: SyncStore, base: string, local: string) {
  await seedPendingEdit(store, base, await hashText(local), {
    entryId: "note", path: "note.md", baseBlobId: "base", localBlobId: "local", createdAt: 1,
  });
  await store.setCursor(100);
  return createVaultAdapter({ "note.md": local, "other.md": "keep me" });
}

// The ordinary pull is already caught up. Only a targeted request can see
// the revision that the server rejected the local edit against.
async function syncStale(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  blobs: Record<string, string>,
  commit: TestCommit,
  targeted: SyncRealtimeSession["listEntryStates"],
) {
  const session = createPushSession(commit);
  const requests = vi.fn(targeted);
  const list = session.listEntryStates;
  session.listEntryStates = request => request.entryIds ? requests(request) : list(request);
  return { ...(await syncOnce(store, vault, blobs, { ...session, serverCursor: 100 })), requests };
}

// Authentication binds the ciphertext to a revision, but a server can replay it.
it("reports an authenticated rollback without overwriting the current file", async ({ store }) => {
  const path = "Folder/note.md";
  const hash = await hashText("current");
  await store.setCursor(4);
  await store.upsertEntry(syncedEntry({ entryId: "note", path, revision: 5, blobId: "current", hash }));
  const vault = createVaultAdapter({ [path]: "current" });
  const { rollback, errors, download } = await syncPage(store, vault, 5, [
    { entryId: "note", revision: 2, blobId: "old", path, text: "old" },
  ]);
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
    const vault = await pendingNote(store, base, local);
    const change = await remoteCommit({
      cursor: 90,
      entryId: "note",
      revision: 3,
      blobId: "remote",
      path: "note.md",
      text: remote,
    });
    const merged = "Remote title\n\nlocal line\n";
    const mergedHash = await hashText(merged);
    const remoteHash = await hashText(remote);
    const commit = vi.fn<TestCommit>(async (mutation) => {
      if (mutation.baseRevision === 2) throw staleRevision(3, 2);
      expect(await store.getDirtyEntryMutation("note")).toMatchObject({
        mutationId: mutation.mutationId, op: "upsert", baseRevision: 3,
        baseBlobId: "remote", baseHash: remoteHash, hash: mergedHash, blobId: mutation.blobId,
      });
      expect(await getRemoteStateById(store, "note")).toMatchObject({
        revision: 3, blobId: "remote", hash: remoteHash,
      });
      expect(await getLocalStateById(store, "note")).toMatchObject({
        path: "note.md", blobId: mutation.blobId, hash: mergedHash,
      });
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
      expect(await getRemoteStateById(store, "note")).toMatchObject({ revision: 4, hash: mergedHash });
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
      ).toMatchObject({ path: "note.md", hash: mergedHash });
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
    const vault = await pendingNote(store, "base", "local");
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
