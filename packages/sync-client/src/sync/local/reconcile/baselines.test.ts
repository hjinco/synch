import { expect, it } from "vitest";
import { restoreScanBaselines } from "./baselines";

it("restores the whole chain when another entry reused an excluded rename's path", () => {
  const row = { deleted: false, hash: "h", blobId: "b", updatedAt: 1 };
  function moved(entryId: string, from: string, to: string) {
    return {
      entryId, dirty: null,
      remote: { ...row, entryId, path: from, revision: 1 },
      local: { ...row, entryId, path: to, localMtime: 2, localSize: 5 },
    };
  }
  const a = moved("a", "a.md", "b.md");
  const b = moved("b", "b.md", "a.md");
  const updates = restoreScanBaselines([a], [a, b, moved("c", "c.md", "d.md")]);
  expect([...updates.keys()]).toEqual(["a", "b"]);
  expect(updates.get("b")).toMatchObject({ local: { path: "b.md", localMtime: null }, clearDirty: true });
});
