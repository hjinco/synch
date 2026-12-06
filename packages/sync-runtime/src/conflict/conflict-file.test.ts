import { expect, it } from "vitest";

import { getAvailableConflictCopyPath } from "./conflict-file";

it("checks successive conflict names before the final extension using one timestamp", async () => {
  const checked: string[] = [];
  const path = await getAvailableConflictCopyPath({
    async exists(candidate) {
      checked.push(candidate);
      return checked.length < 3;
    },
  }, "Folder/note.en.md", () => new Date(2026, 0, 2, 3, 4, 5 + checked.length).getTime());

  const base = "Folder/note.en.sync-conflict-20260102-030405";
  expect(checked).toEqual([`${base}.md`, `${base}-2.md`, `${base}-3.md`]);
  expect(path).toBe(`${base}-3.md`);
});

it("claims distinct names when parallel preparations both see an empty vault", async () => {
  const reserved = new Set<string>();
  const now = () => new Date(2026, 0, 2, 3, 4, 5).getTime();
  const allocate = () => getAvailableConflictCopyPath({ exists: async () => false }, "note.md", now, reserved);

  const paths = await Promise.all([allocate(), allocate()]);
  expect(paths).toEqual(["note.sync-conflict-20260102-030405.md", "note.sync-conflict-20260102-030405-2.md"]);
  expect(reserved).toEqual(new Set(paths));
});
