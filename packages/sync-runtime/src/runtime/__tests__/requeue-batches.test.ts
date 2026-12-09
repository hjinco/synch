import { describe, expect } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { it } from "../../test-support/memory/store-test";
import { encodeUtf8, hashBytes } from "../../content/content";
import { decryptSyncBlob } from "../../test-support/crypto";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { syncOnce } from "./sync-session";
import { testEvents } from "../../test-support/events";
import type { CommitMutationPayload } from "../../test-support/remote/session-contracts";
import { createPushSession, putTestBaseBlob, TEST_VAULT_KEY } from "./helpers";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

describe("Push requeue and batches", () => {
  it.for(["edit", "rename"] as const)("preserves a concurrent %s across the store and Wasm", async (change, { store }) => {
    const path = "Folder/note.md";
    const base = encodeUtf8("base");
    const hash = await hashBytes(base);
    await store.upsertEntry(syncedEntry({ entryId: "entry-note", path, blobId: "base", hash }));
    await putTestBaseBlob(store, { blobId: "base", hash, bytes: base });
    const recorder = testEvents({
      contentRuntime: createTestContentRuntime(), getSyncStore: () => store, getRemoteVaultKey: () => TEST_VAULT_KEY,
    });
    const body = encodeUtf8("pushed");
    const vault = createVaultAdapter({ [path]: body });
    await recorder.edit(path, body);
    const committed: CommitMutationPayload[] = [];
    const session = createPushSession(async mutation => {
      committed.push(mutation);
      if (committed.length === 1) {
        if (change === "rename") {
          await vault.rename(path, "moved.md");
          await recorder.rename(path, "moved.md", body);
        } else {
          await vault.writeText(path, "newer");
          await recorder.edit(path, encodeUtf8("newer"));
        }
      }
      return { cursor: committed.length, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const { errors, conflict, upload } = await syncOnce(store, vault, {}, session);
    expect(errors).toEqual([]);
    expect(conflict).not.toHaveBeenCalled();
    expect(committed.map(m => m.baseRevision)).toEqual([1, 2]);
    const ids = committed.map(m => m.blobId);
    expect(new Set(ids).size).toBe(change === "rename" ? 1 : 2);
    expect(upload.mock.calls.map(([, id]) => id)).toEqual([...new Set(ids)]);
    const expected = change === "rename"
      ? { path: "moved.md", hash: await hashBytes(body) }
      : { path, hash: await hashBytes(encodeUtf8("newer")) };
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({ ...expected, revision: 3 });
    expect(await getLocalStateById(store, "entry-note")).toMatchObject(expected);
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
