import { expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createVaultAdapter, hashText } from "../../test-support/scenarios/pull";
import { syncPages } from "./sync-session";

it.for([undefined, 1])(
  "swaps paths across pages even when the group exceeds the byte budget (%s)",
  async (maxBytesInFlight, { store }) => {
    const vault = createVaultAdapter({ "Folder/a.md": "old a", "Folder/b.md": "old b" });
    for (const id of ["a", "b"]) {
      await store.upsertEntry(syncedEntry({ ...testFile(id), hash: await hashText("old " + id) }));
    }
    const filler = Array.from({ length: 49 }, (_, i) => ({
      ...testFile("filler-" + i),
      cursor: i + 2,
      text: "filler " + i,
    }));
    const { errors, conflict } = await syncPages(
      store,
      vault,
      51,
      [
        [
          {
            ...testFile("a", "Folder/b.md"),
            blobId: "new-a",
            revision: 2,
            cursor: 1,
            blobSize: 38,
            text: "new a",
          },
          ...filler,
        ],
        [{ ...testFile("b", "Folder/a.md"), blobId: "new-b", revision: 2, blobSize: 38, text: "new b" }],
      ],
      { maxBytesInFlight },
    );
    expect(errors).toEqual([]);
    expect(conflict).not.toHaveBeenCalled();
    expect(await store.getCursor()).toBe(51);
    expect(vault.text("Folder/a.md")).toBe("new b");
    expect(vault.text("Folder/b.md")).toBe("new a");
    for (const file of filler) expect(vault.text(file.path)).toBe(file.text);
    expect((await store.getEntryById("entry-a"))?.path).toBe("Folder/b.md");
    expect((await store.getEntryById("entry-b"))?.path).toBe("Folder/a.md");
  },
);

it("moves a chain of owners without losing the last file", async ({ store }) => {
  const vault = createVaultAdapter({
    "Folder/a.md": "old a",
    "Folder/b.md": "old b",
    "Folder/c.md": "old c",
  });
  for (const id of ["a", "b", "c"]) {
    await store.upsertEntry(syncedEntry({ ...testFile(id), hash: await hashText("old " + id) }));
  }
  const { errors, conflict } = await syncPages(store, vault, 3, [
    [
      { ...testFile("a", "Folder/b.md"), blobId: "new-a", revision: 2, cursor: 1, text: "new a" },
      { ...testFile("c", "Folder/a.md"), blobId: "new-c", revision: 2, cursor: 2, text: "new c" },
    ],
    [{ ...testFile("b", "Folder/d.md"), blobId: "new-b", revision: 2, text: "new b" }],
  ]);
  expect(errors).toEqual([]);
  expect(conflict).not.toHaveBeenCalled();
  expect(await store.getCursor()).toBe(3);
  expect(vault.text("Folder/a.md")).toBe("new c");
  expect(vault.text("Folder/b.md")).toBe("new a");
  expect(vault.text("Folder/c.md")).toBeNull();
  expect(vault.text("Folder/d.md")).toBe("new b");
});
