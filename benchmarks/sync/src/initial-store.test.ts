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
