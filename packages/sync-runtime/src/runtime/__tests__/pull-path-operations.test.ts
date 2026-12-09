import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createSyncRuntime } from "../host";
import { testPlatform } from "../../test-support/platform";
import {
  createCommit,
  createEventGate,
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  encryptRemoteMetadata,
  hashText,
  remoteCommit,
  remotePage,
  servePage,
  singlePageSession,
} from "../../test-support/scenarios/pull";
import { getRemoteStateById } from "../../test-support/entries";

describe("Pull path operations", () => {
  it.for(["rename", "delete"] as const)(
    "reports a skipped remote file and clears its warning after a remote %s",
    async (operation, { store, onTestFinished }) => {
      const runtime = createSyncRuntime(testPlatform());
      runtime.setStore(store);
      onTestFinished(() => runtime.dispose());
      const adapter = createVaultAdapter({});
      const path = "bad:name.md";
      const hash = await hashText("remote content");
      const onBlockedSyncFilesChange = vi.fn();
      const service = createPullService(store, adapter, {
        blobClient: await encryptedBlobs({ "blob-remote": "remote content" }),
        onBlockedSyncFilesChange,
      });
      await service.pullOnce(await remotePage(1, [{ entryId: "remote", blobId: "blob-remote", path, hash }]));

      expect(adapter.files.size).toBe(0);
      expect(await store.listDirtyEntries()).toEqual([]);
      await expect(runtime.listBlockedSyncFiles()).resolves.toEqual([
        { path, reason: "incompatible_path", encryptedSizeBytes: null, maxFileSizeBytes: null },
      ]);
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(1);

      const deleted = operation === "delete";
      await service.pullOnce(
        singlePageSession(2, [createCommit({
          cursor: 2,
          entryId: "remote",
          revision: 2,
          baseRevision: 1,
          op: deleted ? "delete" : "upsert",
          blobId: deleted ? null : "blob-remote",
          encryptedMetadata: await encryptRemoteMetadata({
            entryId: "remote",
            revision: 2,
            deleted,
            blobId: deleted ? null : "blob-remote",
            path: deleted ? path : "safe.md",
            hash,
          }),
        })]),
      );
      await expect(runtime.listBlockedSyncFiles()).resolves.toEqual([]);
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(2);
      if (!deleted) expect(adapter.text("safe.md")).toBe("remote content");

      await service.pullOnce(singlePageSession(2, []));
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    "preserves a directory at a tombstone's historical path (already known: %s)",
    async (alreadyKnown) => {
      const store = createTestSyncStore();
      const adapter = createVaultAdapter({ "folder/note.md": "local note" });
      await adapter.mkdir("folder");
      if (alreadyKnown) {
        await store.upsertEntry({
          entryId: "old-file", path: "folder", revision: 2, blobId: null,
          hash: null, deleted: true, updatedAt: 1,
        });
      }
      const commit = await remoteCommit({
        cursor: 2,
        entryId: "old-file",
        revision: 2,
        op: "delete",
        path: "folder",
      });
      const service = createPullService(store, adapter);

      await service.pullOnce(singlePageSession(2, [commit]));
      expect(await store.getCursor()).toBe(2);
      expect(await getRemoteStateById(store, "old-file")).toMatchObject({ revision: 2, deleted: true });
      expect(await adapter.exists("folder")).toBe(true);
      expect(adapter.text("folder/note.md")).toBe("local note");
      expect(adapter.removes).toEqual([]);
      await store.close();
    },
  );

  it("applies remote path changes using a vault rename", async ({ store }) => {
    const adapter = createVaultAdapter({ "Old/path.md": "old content" });
    const suppressionCalls: string[][] = [];
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-rename",
        path: "Old/path.md",
        blobId: "blob-old",
        hash: await hashText("old content"),
      }),
    );

    const { session, blobClient } = await servePage(2, [
      {
        entryId: "entry-rename",
        revision: 2,
        blobId: "blob-new",
        path: "New/path.md",
        body: "renamed content",
      },
    ]);

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient,
    });

    await service.pullOnce(session);

    expect(await store.getCursor()).toBe(2);
    expect(adapter.renames).toEqual([{ oldPath: "Old/path.md", newPath: "New/path.md" }]);
    expect(adapter.removes).toEqual([]);
    expect(adapter.text("Old/path.md")).toBeNull();
    expect(adapter.text("New/path.md")).toBe("renamed content");
    expect(await store.getEntryById("entry-rename")).toEqual({
      entryId: "entry-rename",
      path: "New/path.md",
      revision: 2,
      blobId: "blob-new",
      hash: await hashText("renamed content"),
      deleted: false,
      updatedAt: 2,
      localMtime: null,
      localSize: null,
    });
    expect(suppressionCalls).toEqual([["Old/path.md", "New/path.md"]]);
  });

  it("applies path swaps as one dependency batch", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/a.md": "old a", "Folder/b.md": "old b" });
    const suppressionCalls: string[][] = [];
    await store.upsertEntry(
      syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: await hashText("old a") }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
    );

    const { session, blobClient } = await servePage(3, [
      {
        cursor: 2,
        entryId: "entry-a",
        revision: 2,
        blobId: "blob-a-new",
        path: "Folder/b.md",
        body: "new a",
      },
      { entryId: "entry-b", revision: 2, blobId: "blob-b-new", path: "Folder/a.md", body: "new b" },
    ]);

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient,
    });

    await service.pullOnce(session);
    expect(await store.getCursor()).toBe(3);
    expect(adapter.text("Folder/a.md")).toBe("new b");
    expect(adapter.text("Folder/b.md")).toBe("new a");
    expect((await store.getEntryById("entry-a"))?.path).toBe("Folder/b.md");
    expect((await store.getEntryById("entry-b"))?.path).toBe("Folder/a.md");
    expect(suppressionCalls).toEqual([["Folder/a.md", "Folder/b.md"]]);
  });
});
