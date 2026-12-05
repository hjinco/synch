import { expect, it } from "vitest";
import { localStateForMatchingHash, planServerBackedDelete } from "./local";

const entry = { entryId: "a", path: "a.md", blobId: "b", hash: "h", deleted: false, updatedAt: 10 };
const local = { ...entry, localMtime: 10, localSize: 5 };

it("refreshes only the stat for identical content", () => {
  expect(localStateForMatchingHash(local, "h", { mtime: 15, size: 5 })).toEqual({
    local: { ...local, localMtime: 15 }, statChanged: true,
  });
  expect(localStateForMatchingHash(local, "h", { mtime: 10, size: 5 })).toEqual({ local, statChanged: false });
  expect(localStateForMatchingHash(local, "other", null)).toBeNull();
});

it("queues deletes only for server-backed entries", () => {
  expect(planServerBackedDelete({ ...entry, revision: 0 }, entry.path, 15)).toBeNull();
  const base = { ...entry, revision: 1 };
  expect(planServerBackedDelete(base, entry.path, 15)).toMatchObject({
    local: { deleted: true, path: null, updatedAt: 15 },
    mutation: { base, path: entry.path, hash: null },
  });
});
