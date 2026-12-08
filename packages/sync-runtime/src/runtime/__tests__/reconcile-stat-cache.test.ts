import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { createReconcileService, scanFiles } from "./reconcile-helpers";
import { getLocalStateByPath } from "../../test-support/entries";

describe("Reconcile stat cache", () => {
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
      expect(await getLocalStateByPath(store, path)).toMatchObject({ localMtime: 10.000000000000002 });
    }
  });
});
