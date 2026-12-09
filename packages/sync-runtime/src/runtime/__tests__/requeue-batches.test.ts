import { describe, expect } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { it } from "../../test-support/memory/store-test";
import { encodeUtf8, hashBytes } from "../../content/content";
import { decryptSyncBlob } from "../../crypto/crypto";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { syncOnce } from "./sync-session";
import { testEvents } from "../../test-support/events";
import type { CommitMutationPayload } from "../../realtime-contracts";
import { SyncRealtimeError } from "../../realtime-contracts";
import { createPushSession, putTestBaseBlob, TEST_VAULT_KEY } from "./helpers";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

describe("Push requeue and batches", () => {
  it("rebases a newer local edit that lands while an older push is being accepted", async ({ store }) => {
    const path = "Folder/note.md";
    const baseHash = await hashBytes(encodeUtf8("base body"));
    const pushedHash = await hashBytes(encodeUtf8("pushed body"));
    const newerHash = await hashBytes(encodeUtf8("newer body"));
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-note", path, blobId: "blob-base", hash: baseHash }),
    );
    await putTestBaseBlob(store, { blobId: "blob-base", hash: baseHash, bytes: encodeUtf8("base body") });

    const recorder = testEvents({
      contentRuntime: createTestContentRuntime(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
    });
    await recorder.edit(path, encodeUtf8("pushed body"));

    const vault = createVaultAdapter({ [path]: "pushed body" });
    let firstCommitAccepted = false;
    let nextCursor = 0;
    const committed: CommitMutationPayload[] = [];
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      if (mutation.baseRevision !== committed.length) {
        throw new SyncRealtimeError("stale_revision", "stale revision");
      }

      if (!firstCommitAccepted) {
        firstCommitAccepted = true;
        await vault.writeText(path, "newer body");
        await recorder.edit(path, encodeUtf8("newer body"));
      }

      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const { errors, conflict } = await syncOnce(store, vault, {}, session);
    expect(errors).toEqual([]);
    expect(conflict).not.toHaveBeenCalled();
    expect(committed.map((mutation) => mutation.baseRevision)).toEqual([1, 2]);
    expect(committed[0]?.blobId).not.toBe(committed[1]?.blobId);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({ revision: 3, hash: newerHash });
    expect(await getLocalStateById(store, "entry-note")).toMatchObject({ path, hash: newerHash });
    expect(await store.getEntryById("entry-note")).toMatchObject({ revision: 3, hash: newerHash });
    expect(pushedHash).not.toBe(newerHash);
  });

  it.for(["note.md", "video.mp4"])("uploads %s once when it moves during a push", async (name, { store }) => {
    const oldPath = `Folder/${name}`;
    const nextPath = name;
    const baseHash = await hashBytes(encodeUtf8("base body"));
    const body = encodeUtf8("same body");
    const hash = await hashBytes(body);
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-note", path: oldPath, blobId: "blob-base", hash: baseHash }),
    );
    await putTestBaseBlob(store, { blobId: "blob-base", hash: baseHash, bytes: encodeUtf8("base body") });

    const recorder = testEvents({
      contentRuntime: createTestContentRuntime(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
    });
    await recorder.edit(oldPath, body);

    const vault = createVaultAdapter({ [oldPath]: body });
    let firstCommitAccepted = false;
    let nextCursor = 0;
    const committed: CommitMutationPayload[] = [];
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      if (!firstCommitAccepted) {
        firstCommitAccepted = true;
        await vault.rename(oldPath, nextPath);
        await recorder.rename(oldPath, nextPath, body);
      }

      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const { errors, conflict, upload } = await syncOnce(store, vault, {}, session);
    expect(errors).toEqual([]);
    expect(conflict).not.toHaveBeenCalled();
    expect(upload.mock.calls.map(([, id]) => id)).toEqual([committed[0]?.blobId]);
    expect(committed[1]?.blobId).toBe(committed[0]?.blobId);
    expect(committed.map((mutation) => mutation.baseRevision)).toEqual([1, 2]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({ path: nextPath, revision: 3, hash });
    expect(await getLocalStateById(store, "entry-note")).toMatchObject({ path: nextPath, hash });
  });

  it("pushes a changed upsert after requeueing it in the same drain", async ({ store }) => {
    const staleHash = await hashBytes(encodeUtf8("stale body"));
    const currentHash = await hashBytes(encodeUtf8("current body"));
    await store.upsertEntry(
      syncedEntry({ ...testFile("note"), revision: 0, blobId: "blob-stale", hash: staleHash }),
    );
    await queueMutation(store, {
      ...testFile("note"),
      mutationId: "mutation-stale",
      blobId: "blob-stale",
      hash: staleHash,
    });

    const committed: Array<CommitMutationPayload> = [];
    let nextCursor = 0;
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const vault = createVaultAdapter({ "Folder/note.md": "current body" });
    const { errors, diagnostics: logs, upload } = await syncOnce(store, vault, {}, session);
    expect(errors).toEqual([]);
    const verification = logs
      .getSnapshot()
      .text.split("\n")
      .filter((line) => line.includes('stage="verify"'));
    expect(verification.map((line) => line.match(/status="(\w+)"/)?.[1])).toEqual([
      "started", "failed", "started", "completed",
    ]);
    expect(committed).toHaveLength(1);
    expect(committed[0]?.mutationId).not.toBe("mutation-stale");
    expect(committed[0]?.blobId).not.toBe("blob-stale");
    expect(upload).toHaveBeenCalledOnce();
    const [, blobId, bytes] = upload.mock.calls[0]!;
    expect(blobId).toBe(committed[0]?.blobId);
    expect(await store.getCursor()).toBe(1);
    await expect(decryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId })).resolves.toEqual(encodeUtf8("current body"));
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getEntryByPath("Folder/note.md")).toEqual({
      entryId: "entry-note",
      path: "Folder/note.md",
      revision: 1,
      blobId: committed[0]?.blobId,
      hash: currentHash,
      deleted: false,
      updatedAt: expect.any(Number),
      localMtime: null,
      localSize: encodeUtf8("current body").byteLength,
    });
  });
});
