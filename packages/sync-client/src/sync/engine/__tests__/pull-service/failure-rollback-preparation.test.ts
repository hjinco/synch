import { describe, expect } from "vitest";
import { it } from "../../../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../../../test-support/fixtures/sync";
import {
  collectConflicts,
  conflictTimestamp,
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  hashText,
  remotePage,
  remotePages,
  type PullConflictSummary,
} from "../../../../test-support/scenarios/pull";

describe("SyncPullService failure rollback: preparation", () => {
  it("leaves local state untouched when blob preparation fails", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/note.md": "local body" });
    const conflicts: PullConflictSummary[] = [];
    await store.upsertEntry(
      syncedEntry({ ...testFile("note"), revision: 2, blobId: "blob-old", hash: "local-hash" }),
    );
    await queueMutation(store, {
      ...testFile("note"),
      mutationId: "mutation-note",
      baseRevision: 2,
      blobId: "blob-local-pending",
      hash: "local-hash",
      createdAt: 2,
    });

    const session = await remotePage(3, [
      { ...testFile("note"), revision: 3, blobId: "blob-missing", hash: "remote-hash" },
    ]);
    const service = createPullService(store, adapter, {
      onConflict: collectConflicts(conflicts),
      now: conflictTimestamp,
    });

    await expect(service.pullOnce(session)).rejects.toThrow("missing blob fixture");
    expect(adapter.text("Folder/note.md")).toBe("local body");
    expect(adapter.text("Folder/note.sync-conflict-20260422-101112.md")).toBeNull();
    expect(await store.listDirtyEntries()).toMatchObject([
      { mutationId: "mutation-note", entryId: "entry-note" },
    ]);
    expect(await store.getEntryById("entry-note")).toMatchObject({ path: "Folder/note.md", revision: 2 });
    expect(await store.getCursor()).toBe(0);
    expect(conflicts).toEqual([]);
  });

  it("preserves local conflict copies in completed groups when a later download fails", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/a.md": "local a", "Folder/b.md": "old b" });
    const conflicts: PullConflictSummary[] = [];
    await store.upsertEntry(syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: "local-a-hash" }));
    await store.upsertEntry(
      syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
    );
    await queueMutation(store, {
      ...testFile("a"),
      mutationId: "mutation-a",
      baseRevision: 1,
      blobId: "blob-a-local",
      hash: "local-a-hash",
      createdAt: 2,
    });

    const session = await remotePage(3, [
      { ...testFile("a"), cursor: 2, revision: 2, blobId: "blob-a-new", text: "new a" },
      { ...testFile("b"), revision: 2, blobId: "blob-b-missing", text: "new b" },
    ]);
    const service = createPullService(store, adapter, {
      blobClient: await encryptedBlobs({ "blob-a-new": "new a" }),
      prepareConcurrency: 1,
      onConflict: collectConflicts(conflicts),
      now: conflictTimestamp,
    });

    await expect(service.pullOnce(session)).rejects.toThrow("missing blob fixture");
    expect(adapter.text("Folder/a.md")).toBe("new a");
    expect(adapter.text("Folder/a.sync-conflict-20260422-101112.md")).toBe("local a");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflicts).toHaveLength(1);
    expect(await store.getEntryById("entry-a")).toMatchObject({ revision: 2 });
    expect(await store.getEntryById("entry-b")).toMatchObject({ revision: 1 });
    expect(await store.getCursor()).toBe(0);
  });

  it("checkpoints a completed pull window before a later window fails", async ({ store }) => {
    const adapter = createVaultAdapter();
    const bodies = { "blob-a": "new a", "blob-b": "new b" };

    const session = await remotePages([
      {
        cursor: 3,
        changes: [
          { ...testFile("a"), cursor: 1, text: bodies["blob-a"] },
          { ...testFile("b"), cursor: 2, text: bodies["blob-b"] },
        ],
      },
      { cursor: 3, changes: [{ ...testFile("c"), blobId: "blob-c-missing", text: "new c" }] },
    ]);
    const service = createPullService(store, adapter, {
      blobClient: await encryptedBlobs({ "blob-a": bodies["blob-a"], "blob-b": bodies["blob-b"] }),
      applyWindowSize: 2,
    });

    await expect(service.pullOnce(session)).rejects.toThrow("missing blob fixture");
    expect(adapter.text("Folder/a.md")).toBe("new a");
    expect(adapter.text("Folder/b.md")).toBe("new b");
    expect(adapter.text("Folder/c.md")).toBeNull();
    expect(await store.getCursor()).toBe(2);
  });

  it("does not apply entries after a deferred window item before checkpointing", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/a.md": "old a", "Folder/b.md": "old b" });
    await store.upsertEntry(
      syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: await hashText("old a") }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
    );

    const session = await remotePages([
      {
        cursor: 3,
        changes: [
          {
            cursor: 1,
            entryId: "entry-a",
            revision: 2,
            blobId: "blob-a-new",
            path: "Folder/b.md",
            text: "new a",
          },
          { ...testFile("filler"), cursor: 2, text: "filler" },
        ],
      },
      {
        cursor: 3,
        changes: [
          { entryId: "entry-b", revision: 2, blobId: "blob-b-missing", path: "Folder/a.md", text: "new b" },
        ],
      },
    ]);
    const service = createPullService(store, adapter, {
      blobClient: await encryptedBlobs({ "blob-a-new": "new a", "blob-filler": "filler" }),
      applyWindowSize: 2,
    });

    await expect(service.pullOnce(session)).rejects.toThrow("missing blob fixture");
    expect(adapter.text("Folder/a.md")).toBe("old a");
    expect(adapter.text("Folder/b.md")).toBe("old b");
    expect(adapter.text("Folder/filler.md")).toBeNull();
    expect(await store.getCursor()).toBe(0);
  });
});
