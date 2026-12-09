import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createVaultAdapter, hashText } from "../../test-support/scenarios/pull";
import { syncPage } from "./sync-session";

describe("Pull failure rollback: preparation", () => {
  it("leaves local state untouched when blob preparation fails", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/note.md": "local body" });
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

    const { errors, conflict } = await syncPage(store, adapter, 3, [
      { ...testFile("note"), revision: 3, blobId: "blob-missing", hash: "remote-hash" },
    ]);
    expect(errors[0]).toMatchObject({ message: "missing blob fixture for blob-missing" });
    expect(adapter.text("Folder/note.md")).toBe("local body");
    expect(adapter.conflictPaths()).toEqual([]);
    expect(await store.listDirtyEntries()).toMatchObject([
      { mutationId: "mutation-note", entryId: "entry-note" },
    ]);
    expect(await store.getEntryById("entry-note")).toMatchObject({ path: "Folder/note.md", revision: 2 });
    expect(await store.getCursor()).toBe(0);
    expect(conflict).not.toHaveBeenCalled();
  });

  it("preserves local conflict copies in completed groups when a later download fails", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/a.md": "local a", "Folder/b.md": "old b" });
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

    // Admit one group at a time so the second download fails after the first write.
    const { errors, conflict } = await syncPage(store, adapter, 3, [
      { ...testFile("a"), cursor: 2, revision: 2, blobId: "blob-a-new", text: "new a" },
      { ...testFile("b"), revision: 2, blobId: "blob-b-missing", hash: await hashText("new b") },
    ], { maxBytesInFlight: 1 });
    expect(errors[0]).toMatchObject({ message: "missing blob fixture for blob-b-missing" });
    expect(adapter.text("Folder/a.md")).toBe("new a");
    expect(adapter.conflictPaths()).toHaveLength(1);
    expect(adapter.text(adapter.conflictPaths()[0]!)).toBe("local a");
    expect(adapter.text("Folder/b.md")).toBe("old b");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflict).toHaveBeenCalledOnce();
    expect(await store.getEntryById("entry-a")).toMatchObject({ revision: 2 });
    expect(await store.getEntryById("entry-b")).toMatchObject({ revision: 1 });
    expect(await store.getCursor()).toBe(0);
  });
});
