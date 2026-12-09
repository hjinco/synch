import { expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { testFile, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { decryptSyncBlob } from "../../test-support/crypto";
import { hashBytes } from "../../content/content";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { createVaultAdapter, hashText, seedPendingEdit } from "../../test-support/scenarios/pull";
import { syncPage } from "./sync-session";

it.for(["identical", "included by remote"] as const)(
  "preserves a later save when the pending edit is %s",
  async (initial, { store }) => {
    const path = "note.md";
    const base = "one\ntwo\nthree\nfour\nfive\n";
    const remote = "ONE\ntwo\nTHREE\nfour\nfive\n";
    const local = initial === "identical" ? remote : "ONE\ntwo\nthree\nfour\nfive\n";
    const final = remote.replace("five", "FIVE");
    const vault = createVaultAdapter({ [path]: local });
    await seedPendingEdit(store, base, await hashText(local), {
      entryId: "note",
      path,
      baseBlobId: "base",
      localBlobId: "local",
    });

    // The editor saves after planning, before the vault write.
    const diagnostics = new InMemorySyncDiagnostics("test");
    let saved = false;
    vi.spyOn(diagnostics, "record").mockImplementation((event) => {
      if (!saved && event.type === "file_sync_started" && event.direction === "download") {
        saved = true;
        vault.files.set(path, new TextEncoder().encode(local.replace("five", "FIVE")));
      }
    });
    const commit = vi.fn(async () => {
      expect(await store.getDirtyEntryMutation("note")).toMatchObject({
        baseRevision: 3,
        baseHash: await hashText(remote),
        hash: await hashText(final),
      });
      return { entryId: "note", cursor: 4, revision: 4 };
    });
    const { errors, conflict } = await syncPage(
      store,
      vault,
      3,
      [{ entryId: "note", revision: 3, blobId: "remote", path, text: remote }],
      { diagnostics, commit },
    );
    expect(errors).toEqual([]);
    expect(saved).toBe(true);
    expect(conflict).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
    expect(vault.text(path)).toBe(final);
    expect(await store.getDirtyEntryMutation("note")).toBeNull();
    expect(await store.getCursor()).toBe(4);
  },
);

it("merges under a one-byte budget without calling the host conflict policy", async ({ store }) => {
  const file = testFile("note");
  const local = "\uFEFFintro\none\u2028two\u2029three\n";
  const vault = createVaultAdapter({ [file.path]: local });
  await seedPendingEdit(store, "\uFEFFone\u2028two\u2029three\n", await hashText(local));
  const { errors, getConflictPolicy, upload } = await syncPage(
    store,
    vault,
    3,
    [{ ...file, revision: 3, blobId: "remote", text: "\uFEFFONE\u2028two\u2029three\n" }],
    {
      policy: "prefer-remote",
      maxBytesInFlight: 1,
      commit: async mutation => ({ entryId: mutation.entryId, revision: 4, cursor: 4 }),
    },
  );
  expect(errors).toEqual([]);
  expect(getConflictPolicy).not.toHaveBeenCalled();
  const expected = new TextEncoder().encode("\uFEFFintro\nONE\u2028two\u2029three\n");
  expect(vault.bytes(file.path)).toEqual(expected);
  expect(upload).toHaveBeenCalledOnce();
  const [, blobId, ciphertext] = upload.mock.calls[0]!;
  expect(await decryptSyncBlob(TEST_VAULT_KEY, ciphertext, { blobId })).toEqual(expected);
});

it.for([undefined, "prefer-remote"] as const)(
  "reports the conflict path through Wasm for policy %s",
  async (policy, { store }) => {
    const path = "Folder/image.png";
    const local = Uint8Array.of(0, 255, 9, 3);
    const remote = Uint8Array.of(0, 8, 254, 3);
    const vault = createVaultAdapter({ [path]: local });
    await seedPendingEdit(store, Uint8Array.of(0, 1, 2, 3), await hashBytes(local), { entryId: "file", path });
    const { errors, conflict } = await syncPage(
      store, vault, 3,
      [{ entryId: "file", path, revision: 3, blobId: "remote", hash: await hashBytes(remote) }],
      { binary: { remote }, policy },
    );
    expect(errors).toEqual([]);
    expect(vault.bytes(path)).toEqual(remote);
    const copies = vault.conflictPaths();
    expect(copies).toHaveLength(policy === "prefer-remote" ? 0 : 1);
    if (copies.length) expect(vault.bytes(copies[0]!)).toEqual(local);
    expect(conflict).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      entryId: "file", reason: "local_pending_mutation", originalPath: path, conflictPath: copies[0] ?? null,
    }));
  },
);

it("preserves a file created after planning a conflict copy", async ({ store }) => {
  const path = "image.png";
  const local = Uint8Array.of(1);
  const remote = Uint8Array.of(2);
  const other = Uint8Array.of(3);
  const vault = createVaultAdapter({ [path]: local });
  const attempts: string[] = [];
  Object.assign(vault, {
    async writeBytesIfAbsent(name: string, bytes: Uint8Array) {
      attempts.push(name);
      await vault.writeBinary(name, attempts.length === 1 ? other : bytes);
      return attempts.length !== 1;
    },
  });
  await seedPendingEdit(store, Uint8Array.of(0), await hashBytes(local), { entryId: "file", path });
  const { errors, conflict } = await syncPage(store, vault, 3, [
    { entryId: "file", path, revision: 3, blobId: "remote", hash: await hashBytes(remote) },
  ], { binary: { remote } });
  expect(errors).toEqual([]);
  expect(attempts).toHaveLength(2);
  expect(vault.bytes(attempts[0]!)).toEqual(other);
  expect(vault.bytes(attempts[1]!)).toEqual(local);
  expect(vault.bytes(path)).toEqual(remote);
  expect(conflict).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conflictPath: attempts[1] }));
});

it("falls back on dense edits without retaining large line buffers in Wasm", async ({ store }) => {
  const { initSync, wasmBase64 } = await import("../../bindings.js");
  const { memory } = initSync({ module: Uint8Array.from(atob(wasmBase64), (c) => c.charCodeAt(0)) });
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
