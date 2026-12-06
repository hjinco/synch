import { expect, it } from "vitest";
import { restoreScanBaselines } from "./baselines";

it("restores the whole chain when another entry reused an excluded rename's path", () => {
  const row = { deleted: false, hash: "h", blobId: "b", updatedAt: 1 };
  function moved(entryId: string, from: string, to: string) {
    return {
      entryId,
      remote: { ...row, entryId, path: from, revision: 1 },
      local: { ...row, entryId, path: to, localMtime: 2, localSize: 5 },
    };
  }
  const a = moved("a", "a.md", "b.md");
  const b = moved("b", "b.md", "a.md");
  const updates = restoreScanBaselines([a], [a, b, moved("c", "c.md", "d.md")]);
  expect(updates.map(update => update.entryId)).toEqual(["a", "b"]);
  expect(updates[1]).toMatchObject({ local: { path: "b.md", localMtime: null }, clearDirty: true });
});

it("forgets a local-only displaced owner once and leaves deleted paths unclaimed", () => {
  const row = { hash: "h", blobId: "b", updatedAt: 1, deleted: false };
  const a = { entryId: "a", local: null, remote: { ...row, entryId: "a", path: "a.md", revision: 2 } };
  const local = { ...row, entryId: "b", path: "a.md", localMtime: 1, localSize: 3 };
  const b = { entryId: "b", local, remote: { ...row, entryId: "b", path: "b.md", revision: 0 } };
  const deleted = { ...b, entryId: "c", local: { ...local, entryId: "c", deleted: true } };
  expect(restoreScanBaselines([a, a], [b, deleted])).toMatchObject([
    { entryId: "a", clearDirty: true },
    { entryId: "b", deleteEntry: true },
  ]);
});
