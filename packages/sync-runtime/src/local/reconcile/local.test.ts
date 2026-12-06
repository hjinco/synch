import { expect, it } from "vitest";
import { planLocalChange } from "./local";

const entry = { entryId: "a", path: "a.md", blobId: "b", hash: "h", deleted: false, updatedAt: 10 };
const local = { ...entry, localMtime: 10, localSize: 5 };

it("refreshes only the stat for identical content", () => {
  const change = {
    kind: "upsert", source: "edit", path: entry.path, hash: "h", existing: local,
    base: null, pending: null, stat: { mtime: 10, size: 5 },
  } as const;
  expect(planLocalChange({ ...change, stat: { mtime: 15, size: 5 } })).toEqual({
    kind: "refresh", local: { ...local, localMtime: 15 },
  });
  expect(planLocalChange(change)).toEqual({ kind: "ignore" });
  expect(planLocalChange({ ...change, hash: "other" })).toEqual({ kind: "upsert", requireBaseBlob: false });
});

it("queues deletes only for server-backed entries", () => {
  const change = { kind: "delete", path: entry.path, now: 15 } as const;
  expect(planLocalChange({ ...change, base: { ...entry, revision: 0 } })).toEqual({ kind: "forget" });
  const base = { ...entry, revision: 1 };
  expect(planLocalChange({ ...change, base })).toMatchObject({
    kind: "delete",
    deletion: {
      local: { deleted: true, path: null, updatedAt: 15 },
      mutation: { base, path: entry.path, hash: null },
    },
  });
});
