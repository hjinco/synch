import { expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { applyRemoteState } from "../../test-support/entries";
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

it("passes the pending owner through the Wasm recovery error and prioritizes it on retry", async ({ store }) => {
  const path = ".obsidian/graph.json";
  const previous = ".obsidian/appearance.json";
  const local = '{"version":"local"}';
  const hash = await hashText(local);
  const base = { revision: 1, blobId: "base", hash: await hashText("base"), deleted: false, updatedAt: 1 };
  const vault = createVaultAdapter({ [path]: local });
  await applyRemoteState(store, { ...base, entryId: "old", path: null });
  await queueMutation(store, {
    entryId: "old", mutationId: "stale-delete", op: "delete", baseRevision: 1, blobId: null, hash: null, path,
  });
  await store.setCursor(100);
  const recovered = await remoteCommit({
    cursor: 90, entryId: "old", revision: 2, blobId: "remote", path, text: "remote",
  });
  let owner = await remoteCommit({ cursor: 95, entryId: "owner", revision: 1, blobId: "base", path: previous, hash: base.hash });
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
    const old = request.entryIds[0] === "old";
    // The rename arrives while the targeted recovery request is in flight.
    if (old && !(await store.getEntryById("owner"))) {
      await store.upsertEntry(syncedEntry({ entryId: "owner", path, blobId: "local", hash }));
      await applyRemoteState(store, { ...base, entryId: "owner", path: previous });
      await queueMutation(store, {
        entryId: "owner", mutationId: "edit", baseRevision: 1, blobId: "local", hash, path, createdAt: 101,
      });
    }
    return singlePageSession(owner.revision === 1 ? 100 : 101, [old ? recovered : owner]).listEntryStates(request);
  };
  const { runtime, errors } = await syncOnce(store, vault, { remote: "remote" }, { ...session, serverCursor: 100 });
  expect(errors).toEqual([expect.any(RecoveryPendingDependenciesError)]);
  expect(errors[0]).toMatchObject({ entryIds: ["owner"] });
  await runtime.syncNow();
  expect(committed).toEqual(["old", "owner", "old"]);
  expect(await store.listDirtyEntries()).toEqual([]);
  expect(vault.writes).toEqual([]);
});
