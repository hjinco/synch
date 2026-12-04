import { describe, expect } from "vitest";
import { createTestContentRuntime } from "../../../../test-support/fixtures/content-runtime";
import { createTestSyncStore } from "../../../../test-support/memory/in-memory-sync-store";
import { it } from "../../../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../../../test-support/fixtures/sync";
import { createPullService, createVaultAdapter, encryptedBlobs, hashText, remotePages } from "../../../../test-support/scenarios/pull";

describe("SyncPullService deferred path dependencies", () => {
  it.each([undefined, 1])(
    "defers cross-window path swaps and completes oversized groups (budget %s)",
    async (maxBytesInFlight) => {
      const store = createTestSyncStore();
      const adapter = createVaultAdapter({ "Folder/a.md": "old a", "Folder/b.md": "old b" });
      await store.upsertEntry(
        syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: await hashText("old a") }),
      );
      await store.upsertEntry(
        syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
      );

      const session = await remotePages([
        {
          cursor: 2,
          changes: [
            {
              cursor: 1,
              entryId: "entry-a",
              revision: 2,
              blobId: "blob-a-new",
              blobSize: 38,
              path: "Folder/b.md",
              text: "new a",
            },
            { ...testFile("filler"), text: "filler" },
          ],
        },
        {
          cursor: 3,
          changes: [
            {
              entryId: "entry-b",
              revision: 2,
              blobId: "blob-b-new",
              blobSize: 38,
              path: "Folder/a.md",
              text: "new b",
            },
          ],
        },
      ]);
      const client = await encryptedBlobs({
        "blob-a-new": "new a",
        "blob-b-new": "new b",
        "blob-filler": "filler",
      });
      const conflicts: Array<{ entryId: string; conflictPath: string | null }> = [];

      const service = createPullService(store, adapter, {
        contentRuntime: createTestContentRuntime({ maxBytesInFlight }),
        blobClient: client,
        applyWindowSize: 2,
        onConflict(event) {
          conflicts.push({ entryId: event.entryId, conflictPath: event.conflictPath });
        },
      });

      await expect(service.pullOnce(session)).resolves.toMatchObject({
        cursor: 3,
        entriesApplied: 3,
        filesWritten: 3,
        filesDeleted: 2,
        conflictsCreated: 0,
      });
      expect(adapter.text("Folder/a.md")).toBe("new b");
      expect(adapter.text("Folder/b.md")).toBe("new a");
      expect(adapter.text("Folder/filler.md")).toBe("filler");
      expect(conflicts).toEqual([]);

      await store.close();
    },
  );

  it("defers entries that target a deferred owner's current path", async ({ store }) => {
    const adapter = createVaultAdapter({
      "Folder/a.md": "old a",
      "Folder/b.md": "old b",
      "Folder/c.md": "old c",
    });
    await store.upsertEntry(
      syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: await hashText("old a") }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("c"), blobId: "blob-c-old", hash: await hashText("old c") }),
    );

    const session = await remotePages([
      {
        cursor: 2,
        changes: [
          {
            cursor: 1,
            entryId: "entry-a",
            revision: 2,
            blobId: "blob-a-new",
            path: "Folder/b.md",
            text: "new a",
          },
          { entryId: "entry-c", revision: 2, blobId: "blob-c-new", path: "Folder/a.md", text: "new c" },
        ],
      },
      {
        cursor: 3,
        changes: [
          { entryId: "entry-b", revision: 2, blobId: "blob-b-new", path: "Folder/d.md", text: "new b" },
        ],
      },
    ]);
    const client = await encryptedBlobs({
      "blob-a-new": "new a",
      "blob-b-new": "new b",
      "blob-c-new": "new c",
    });
    const conflicts: Array<{ entryId: string; conflictPath: string | null }> = [];

    const service = createPullService(store, adapter, {
      blobClient: client,
      applyWindowSize: 2,
      onConflict(event) {
        conflicts.push({ entryId: event.entryId, conflictPath: event.conflictPath });
      },
    });

    await expect(service.pullOnce(session)).resolves.toMatchObject({
      cursor: 3,
      entriesApplied: 3,
      filesWritten: 3,
      filesDeleted: 2,
      conflictsCreated: 0,
    });
    expect(adapter.text("Folder/a.md")).toBe("new c");
    expect(adapter.text("Folder/b.md")).toBe("new a");
    expect(adapter.text("Folder/d.md")).toBe("new b");
    expect(conflicts).toEqual([]);
  });
});
