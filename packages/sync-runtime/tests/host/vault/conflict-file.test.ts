import { expect, it } from "bun:test";

import { getAvailableConflictCopyPath } from "../../../src/host/conflict";

// Naming and claim rules are tested in crates/sync-rules/src/tests/files.rs.
// This covers the Wasm boundary: host local time, async callbacks and the shared Set.
it("names copies in host local time and claims them in the caller's set", async () => {
  const reserved = new Set(["Folder/note.sync-conflict-20260102-030405.md"]);
  const checked: string[] = [];
  const path = await getAvailableConflictCopyPath(
    {
      async exists(candidate) {
        checked.push(candidate);
        return checked.length < 2;
      },
    },
    "Folder/note.md",
    () => new Date(2026, 0, 2, 3, 4, 5).getTime(),
    reserved,
  );

  const base = "Folder/note.sync-conflict-20260102-030405";
  expect(checked).toEqual([`${base}-2.md`, `${base}-3.md`]);
  expect(path).toBe(`${base}-3.md`);
  expect(reserved).toEqual(new Set([`${base}.md`, path]));
});

it("rejects with the host lookup error", async () => {
  const failure = new Error("stat failed");
  await expect(
    getAvailableConflictCopyPath(
      {
        exists: async () => {
          throw failure;
        },
      },
      "note.md",
    ),
  ).rejects.toBe(failure);
});
