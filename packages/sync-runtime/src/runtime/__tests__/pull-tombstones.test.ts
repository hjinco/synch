import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { syncPage } from "./sync-session";

describe("Pull tombstones", () => {
  it("applies retained delete tombstones for old clients without a full rebuild", async ({ store }) => {
    const adapter = createVaultAdapter({
      "Folder/note.md": "local stale body",
      "Local/orphan.md": "local orphan",
    });
    await store.setCursor(1);
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-stale", path: "Folder/note.md", blobId: "old-blob", hash: "old-hash" }),
    );
    await queueMutation(store, {
      mutationId: "mutation-stale",
      entryId: "entry-stale",
      baseRevision: 1,
      blobId: "blob-local-pending",
      hash: "local-hash",
      createdAt: 2,
      path: "Folder/note.md",
    });

    const { errors, conflict } = await syncPage(store, adapter, 11, [
      {
        cursor: 10,
        entryId: "entry-stale",
        op: "delete",
        revision: 2,
        baseRevision: 1,
        path: "Folder/note.md",
      },
      { ...testFile("catchup"), text: "catchup body" },
    ]);
    expect(errors).toEqual([]);
    expect(conflict).toHaveBeenCalledOnce();
    expect(adapter.text("Folder/note.md")).toBeNull();
    expect(adapter.text("Folder/catchup.md")).toBe("catchup body");
    expect(adapter.text("Local/orphan.md")).toBe("local orphan");
    expect(adapter.conflictPaths()).toHaveLength(1);
    expect(adapter.text(adapter.conflictPaths()[0]!)).toBe("local stale body");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(11);
    expect(await store.getEntryById("entry-stale")).toMatchObject({
      path: "Folder/note.md",
      revision: 2,
      deleted: true,
    });
    expect((await store.getEntryById("entry-catchup"))?.revision).toBe(1);
  });
});
