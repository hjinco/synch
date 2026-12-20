import { expect } from "bun:test";
import { it } from "../support/memory/store-test";
import { testFile } from "../support/fixtures/sync";
import { hashBytes } from "@synch/sync-runtime/content";
import { createVaultAdapter, hashText, seedPendingEdit } from "../support/scenarios/pull";
import { syncPage } from "./sync-session";

it.for([undefined, "prefer-remote"] as const)(
  "reports the conflict path through Wasm for policy %s",
  async (policy, { store }) => {
    const path = "Folder/image.png";
    const local = Uint8Array.of(0, 255, 9, 3);
    const remote = Uint8Array.of(0, 8, 254, 3);
    const vault = createVaultAdapter({ [path]: local });
    await seedPendingEdit(store, Uint8Array.of(0, 1, 2, 3), await hashBytes(local), {
      entryId: "file",
      path,
      createdAt: Date.UTC(2024, 1, 29, 23, 59, 59),
    });
    const { errors, conflict } = await syncPage(
      store,
      vault,
      3,
      [{ entryId: "file", path, revision: 3, blobId: "remote", hash: await hashBytes(remote) }],
      { binary: { remote }, policy },
    );
    expect(errors).toEqual([]);
    const conflictPath = policy === "prefer-remote" ? null : vault.conflictPaths()[0];
    if (!policy) expect(conflictPath).toBe("Folder/image.sync-conflict-20240229-235959.png");
    expect(conflict).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        entryId: "file",
        reason: "local_pending_mutation",
        originalPath: path,
        conflictPath,
      }),
    );
  },
);

it("falls back on dense edits without retaining large line buffers in Wasm", async ({ store }) => {
  const { initSync, wasmBase64 } = await import("./bindings.js");
  const { memory } = initSync({ module: Buffer.from(wasmBase64, "base64") });
  const base = "a\n".repeat(500_000);
  const local = base + "local";
  const remote = base + "remote";
  await seedPendingEdit(store, base, await hashText(local));
  const vault = createVaultAdapter({ "Folder/note.md": local });
  const before = memory.buffer.byteLength;
  const { errors } = await syncPage(store, vault, 3, [
    { ...testFile("note"), revision: 3, blobId: "remote", text: remote },
  ]);
  expect(errors).toEqual([]);
  expect(memory.buffer.byteLength - before).toBeLessThan(8 * 1024 * 1024);
  expect(vault.conflictPaths()).toHaveLength(1);
  expect(vault.text(vault.conflictPaths()[0]!)).toBe(local);
  expect(vault.text("Folder/note.md")).toBe(remote);
});

it("preserves the original when an editor saves and undoes an edit during conflict preparation", async ({
  store,
}) => {
  const path = "Folder/image.png";
  const vault = createVaultAdapter({ [path]: "local" });
  await seedPendingEdit(store, "base", await hashText("local"), { entryId: "file", path });
  let edited = false;
  let undo = false;
  const adapter = {
    ...vault,
    async statKind(candidate: string) {
      if (!edited && candidate.includes(".sync-conflict-")) {
        edited = true;
        undo = true;
        await vault.writeText(path, "temporary edit");
      }
      return vault.statKind(candidate);
    },
    async readBytes(candidate: string) {
      const bytes = await vault.readBytes(candidate);
      if (candidate === path && undo) {
        undo = false;
        await vault.writeText(path, "local");
      }
      return bytes;
    },
  };
  const { errors } = await syncPage(store, adapter, 3, [
    { entryId: "file", path, revision: 3, blobId: "remote", text: "remote" },
  ]);
  expect(edited).toBe(true);
  expect(undo).toBe(false);
  expect(errors).toEqual([]);
  expect(vault.text(path)).toBe("remote");
  expect(vault.conflictPaths().map((copy) => vault.text(copy))).toEqual(["local"]);
});
