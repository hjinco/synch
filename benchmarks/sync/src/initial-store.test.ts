import { expect, it } from "bun:test";
import type { EntryLookup, EntryRecord, EntryWrites } from "@synch/sync-runtime/store";
import { createEmptyEntryRecord, InMemorySyncStore } from "@synch/sync-runtime/testing";
import { InitialStore } from "./initial-store";

it("keeps indexed benchmark reads in sync with the original store across updates and removals", async () => {
  const stores = [new InitialStore(), new InMemorySyncStore()];
  const queries: EntryLookup[] = [
    { id: "a" }, { id: "b" }, { localPath: "first" }, { remotePath: "second" }, { mutationId: "m" },
    { pending: { limit: 1, exclude: [] } }, { pending: { limit: null, exclude: ["b"] } },
  ];
  async function write(put: EntryRecord[], remove: string[] = []) {
    const writes: EntryWrites = { put, remove, blobs: [], progress: { completedEntries: 0, totalEntries: 0 } };
    const before = await stores[1].readEntries(queries);
    for (const store of stores) {
      await store.transactEntries({ op: "test", entries: queries, blobs: [] }, entries => {
        expect(entries).toEqual(before);
        return writes;
      });
    }
    expect(await stores[0].readEntries(queries)).toEqual(await stores[1].readEntries(queries));
  }
  const a: EntryRecord = {
    ...createEmptyEntryRecord("a"), localPathKey: "first", remotePathKey: "second",
    pendingMutationId: "m", pendingCreatedAt: 3, pendingStatus: "pending",
  };
  const b: EntryRecord = { ...createEmptyEntryRecord("b"), pendingCreatedAt: 1, pendingStatus: "pending" };
  await write([a, b]);
  a.localPathKey = null;
  const [[row]] = await stores[0].readEntries([{ id: "a" }]);
  expect(row.localPathKey).toBe("first");
  row.remotePathKey = null;
  expect(await stores[0].readEntries(["all", ...queries])).toEqual(await stores[1].readEntries(["all", ...queries]));
  await write([{ ...a, pendingMutationId: null }, { ...b, localPathKey: "first" }], ["b"]);
  await write([], ["a", "b"]);
});

it("preserves pending order, exclusions and read isolation through a drain and requeue", async () => {
  const fast = new InitialStore();
  const reference = new InMemorySyncStore();
  const dirty = (id: string, time: number): EntryRecord => ({
    ...createEmptyEntryRecord(id), pendingStatus: "pending", pendingCreatedAt: time, pendingMutationId: "m-" + id,
  });
  const queries: EntryLookup[] = [0, 1, 2, null].flatMap(limit => [
    { pending: { limit, exclude: [] } }, { pending: { limit, exclude: ["a", "c"] } },
  ]);
  async function change(put: EntryRecord[], remove: string[] = []) {
    for (const store of [fast, reference]) {
      await store.transactEntries({ op: "test", entries: [], blobs: [] }, () =>
        ({ put, remove, blobs: [], progress: { completedEntries: 0, totalEntries: 0 } }));
    }
    const want = await reference.readEntries(queries);
    const got = await fast.readEntries(queries);
    expect(got).toEqual(want);
    for (const row of got.flat()) row.pendingCreatedAt = 0;
    expect(await fast.readEntries(queries)).toEqual(want);
  }
  await change([dirty("c", 3), dirty("d", 3), dirty("a", 1), dirty("b", 1)]);
  await change([createEmptyEntryRecord("a")]);
  await change([], ["c"]);
  await change([dirty("d", 1), dirty("a", 0)]);
  await change([dirty("a", 4)], ["a"]);
  await change([], ["a", "b", "d"]);
  await change([dirty("b", 2)]);
  const before = fast.io.storeRowsWritten;
  expect(await fast.transactEntries({ op: "test", entries: queries, blobs: [] }, () => null)).toBe(false);
  expect(fast.io.storeRowsWritten).toBe(before);
  expect(await fast.readEntries(queries)).toEqual(await reference.readEntries(queries));
});
