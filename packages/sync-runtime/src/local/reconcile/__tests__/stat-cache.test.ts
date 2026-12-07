import { describe, expect } from "vitest";
import { it } from "../../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../../content/content";
import { createReconcileService, localFile, scanFiles } from "./helpers";

describe("SyncLocalReconcileService stat cache", () => {
  it("skips reading unchanged files when local stat cache matches", async ({ store }) => {
    const hash = await hashBytes(encodeUtf8("same body"));
    await store.upsertEntry(
      syncedEntry({
        ...testFile("unchanged", "Folder/file.md"),
        revision: 4,
        hash,
        localMtime: 10,
        localSize: 9,
      }),
    );
    let reads = 0;

    const service = createReconcileService(store, {
      scanner: scanFiles({
        path: "Folder/file.md",
        mtime: 10,
        size: 9,
        async readBytes() {
          reads += 1;
          return encodeUtf8("same body");
        },
      }),
    });

    await expect(service.reconcileOnce()).resolves.toEqual({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    expect(reads).toBe(0);
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("maps requested hashes back to the right files across scan batches", async ({ store }) => {
    const bytes = encodeUtf8("same body");
    const hash = await hashBytes(bytes);
    const reads: string[] = [];
    const files = [];
    for (let i = 0; i <= 500; i++) {
      const path = `Notes/${i}.md`;
      await store.upsertEntry(syncedEntry({
        ...testFile(String(i), path), revision: 1, hash, localMtime: 10, localSize: bytes.length,
      }));
      files.push({
        path, size: bytes.length, mtime: i === 1 || i === 500 ? 10.000000000000002 : 10,
        async readBytes() { reads.push(path); return bytes; },
      });
    }
    const service = createReconcileService(store, { scanner: scanFiles(...files) });
    await expect(service.reconcileOnce()).resolves.toMatchObject({ filesQueuedForUpsert: 0 });
    expect(reads.sort()).toEqual(["Notes/1.md", "Notes/500.md"]);
    for (const path of reads) {
      expect(await store.getLocalStateByPath(path)).toMatchObject({ localMtime: 10.000000000000002 });
    }
  });

  it("updates only local stat cache when hash still matches", async ({ store }) => {
    const bytes = encodeUtf8("same body");
    const hash = await hashBytes(bytes);
    await store.upsertEntry(
      syncedEntry({ ...testFile("stat-changed", "Folder/file.md"), revision: 4, hash }),
    );

    const service = createReconcileService(store, { scanner: scanFiles(localFile("Folder/file.md", bytes)) });

    await expect(service.reconcileOnce()).resolves.toEqual({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    expect(await store.getEntryById("entry-stat-changed")).toMatchObject({
      entryId: "entry-stat-changed",
      hash,
      localMtime: 10,
      localSize: bytes.byteLength,
    });
    expect(await store.listDirtyEntries()).toEqual([]);
  });
});
