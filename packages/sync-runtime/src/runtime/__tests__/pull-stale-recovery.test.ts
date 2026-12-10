import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { applyLocalState, applyRemoteState } from "../../test-support/entries";
import { queueMutation, syncedEntry } from "../../test-support/fixtures/sync";
import { RecoveryPendingDependenciesError } from "../../errors";
import { syncOnce, syncPage } from "./sync-session";
import { createPushSession, staleRevision } from "./helpers";
import {
  createCommit,
  createVaultAdapter,
  hashText,
  remoteCommit,
  singlePageSession,
} from "../../test-support/scenarios/pull";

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
      const session = createPushSession(async mutation => {
        committed.push(mutation.entryId);
        if (mutation.entryId === "old") throw staleRevision(2, 1);
        owner = createCommit({ ...mutation, revision: 2, cursor: 101 });
        return { cursor: 101, entryId: mutation.entryId, revision: 2 };
      });
      const list = session.listEntryStates;
      session.listEntryStates = async request => {
        if (!request.entryIds) return list(request);
        // The edit arrives after the stale push, before recovery discovers the owner.
        if (request.entryIds[0] === "old" && !(await store.getEntryById("owner"))) {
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
          request.entryIds[0] === "old" ? recovered : owner,
        ]).listEntryStates(request);
      };
      const { runtime, errors } = await syncOnce(store, vault, { remote }, { ...session, serverCursor: 100 });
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
