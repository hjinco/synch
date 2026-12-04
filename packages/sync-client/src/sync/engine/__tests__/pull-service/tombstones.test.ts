import { describe, expect } from "vitest";
import { it } from "../../../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../../../test-support/fixtures/sync";
import {
  conflictTimestamp,
  createEventGate,
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  pullResult,
  remotePage,
} from "../../../../test-support/scenarios/pull";

describe("SyncPullService tombstones", () => {
  it("applies retained delete tombstones for old clients without a full rebuild", async ({ store }) => {
    const adapter = createVaultAdapter({
      "Folder/note.md": "local stale body",
      "Local/orphan.md": "local orphan",
    });
    const suppressionCalls: string[][] = [];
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

    const session = await remotePage(11, [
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
    const client = await encryptedBlobs({ "blob-catchup": "catchup body" });

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient: client,
      now: conflictTimestamp,
    });

    await expect(service.pullOnce(session)).resolves.toEqual(
      pullResult({ cursor: 11, entriesApplied: 2, filesWritten: 1, filesDeleted: 1, conflictsCreated: 1 }),
    );
    expect(adapter.text("Folder/note.md")).toBeNull();
    expect(adapter.text("Folder/catchup.md")).toBe("catchup body");
    expect(adapter.text("Local/orphan.md")).toBe("local orphan");
    expect(adapter.text("Folder/note.sync-conflict-20260422-101112.md")).toBe("local stale body");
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
