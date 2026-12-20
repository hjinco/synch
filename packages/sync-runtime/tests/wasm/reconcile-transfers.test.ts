import { expect, vi } from "bun:test";
import { createEmptyEntryRecord } from "@synch/sync-runtime/testing";
import type { EntryRecord, SyncStore } from "@synch/sync-runtime/store";
import { it } from "../support/memory/store-test";
import { createScan } from "../support/scenarios/operations";

const uuid = (n: number) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");

function transfer(i: number, queued: boolean) {
  const entryId = uuid(i);
  const path = i + ".md";
  const hash = "ab".repeat(32);
  const mutation = uuid(i + 1000);
  const v3 = {
    metadataKeyVersion: 1,
    contentKeyVersion: 1,
    length: 4,
    contentRef: { rootKind: "block" as const, rootId: uuid(i + 2000) },
  };
  return {
    ...createEmptyEntryRecord(entryId),
    localKnown: true,
    localPath: path,
    localPathKey: path,
    localHash: hash,
    localV3: v3,
    localSize: 4,
    localMtime: 2,
    localDeleted: false,
    dirty: true,
    pendingMutationId: mutation,
    pendingCreatedAt: 1,
    pendingHash: hash,
    pendingOp: "upsert" as const,
    pendingStatus: "pending" as const,
    pendingBaseRevision: 0,
    pendingV3: v3,
    pendingEncryptedMetadata: JSON.stringify({
      version: 2,
      keyVersion: 1,
      nonce: "AAAAAAAAAAAAAAAA",
      ciphertext: "AAAAAAAAAAAAAAAAAAAAAA==",
    }),
    // Only the full record tells the runtime whether dispatch has started.
    ...(queued ? { queuedBlockMutationId: mutation } : {}),
  };
}

async function seed(store: SyncStore, rows: EntryRecord[]) {
  await store.transactEntries({ op: "reconcile", entries: [], blobs: [] }, () => ({
    put: rows,
    remove: [],
    blobs: [],
    progress: { totalEntries: rows.length, completedEntries: 0 },
  }));
}

it("rechecks transfer journals in bounded groups and preserves unsent and dispatched files", async ({
  store,
}) => {
  const rows = Array.from({ length: 259 }, (_, i) => transfer(i, i % 2 === 0));
  await seed(store, rows);
  const readBytes = vi.fn(async () => new Uint8Array(4));
  const service = createScan(store, {
    scanner: {
      listFiles: async () => rows.map((r) => ({ path: r.localPath, size: 4, mtime: 2, readBytes })),
    },
  });
  const read = vi.spyOn(store, "readEntries");
  const write = vi.spyOn(store, "transactEntries");
  expect(await service.reconcileOnce()).toEqual({
    filesScanned: 130,
    filesQueuedForUpsert: 0,
    filesQueuedForDelete: 0,
  });
  const batches = read.mock.calls
    .map(([lookups]) => lookups)
    .filter(
      (lookups) => lookups.length && lookups.every((lookup) => lookup !== "all" && "id" in lookup),
    );
  expect(batches.flat()).toEqual(rows.map((row) => ({ id: row.entryId })));
  expect(batches.map((batch) => batch.length)).toEqual([128, 128, 3]);
  expect(write).not.toHaveBeenCalled();
  expect(readBytes).not.toHaveBeenCalled();
});

it("protects a missing transfer and keeps later results aligned", async ({ store }) => {
  const rows = [transfer(1, true), transfer(2, true), transfer(3, true), transfer(4, false)];
  await seed(store, rows);
  const service = createScan(store, {
    scanner: {
      listFiles: async () =>
        rows.map((r) => ({
          path: r.localPath,
          size: 4,
          mtime: 2,
          readBytes: async () => new Uint8Array(4),
        })),
    },
  });
  const read = store.readEntries.bind(store);
  vi.spyOn(store, "readEntries").mockImplementation(async (lookups) => {
    const groups = await read(lookups);
    return groups.map((group, i) => {
      const lookup = lookups[i];
      return lookup !== "all" && "id" in lookup && lookup.id === rows[1].entryId ? [] : group;
    });
  });
  const write = vi.spyOn(store, "transactEntries");
  expect(await service.reconcileOnce()).toEqual({
    filesScanned: 2,
    filesQueuedForUpsert: 0,
    filesQueuedForDelete: 0,
  });
  expect(write).not.toHaveBeenCalled();
});

it("rejects an out-of-order transfer lookup before it can publish changes", async ({ store }) => {
  await seed(store, [transfer(1, true), transfer(2, false)]);
  const service = createScan(store);
  const read = store.readEntries.bind(store);
  vi.spyOn(store, "readEntries").mockImplementation(async (lookups) => {
    const groups = await read(lookups);
    return lookups.length === 2 ? groups.reverse() : groups;
  });
  const write = vi.spyOn(store, "transactEntries");
  await expect(service.reconcileOnce()).rejects.toThrow("Unexpected transfer state ID");
  expect(write).not.toHaveBeenCalled();
});
