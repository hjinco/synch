import { expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { testFile, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { decryptSyncBlob } from "../../test-support/crypto";
import { hashBytes } from "../../content/content";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { createVaultAdapter, hashText, seedPendingEdit } from "../../test-support/scenarios/pull";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";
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

it("publishes a byte-preserving merge before consulting the fallback conflict policy", async ({ store }) => {
  const base = "\uFEFFone\u2028two\u2029three\n";
  const local = "\uFEFFintro\none\u2028two\u2029three\n";
  const remote = "\uFEFFONE\u2028two\u2029three\n";
  const merged = "\uFEFFintro\nONE\u2028two\u2029three\n";
  const file = testFile("note");
  const vault = createVaultAdapter({ [file.path]: local });
  await seedPendingEdit(store, base, await hashText(local));
  const remoteHash = await hashText(remote);
  const hash = await hashText(merged);
  const commit = vi.fn(async () => {
    expect(await getRemoteStateById(store, file.entryId)).toMatchObject({
      revision: 3,
      blobId: "remote",
      hash: remoteHash,
    });
    expect(await getLocalStateById(store, file.entryId)).toMatchObject({ hash, blobId: expect.any(String) });
    expect(await store.getDirtyEntryMutation(file.entryId)).toMatchObject({
      op: "upsert",
      baseRevision: 3,
      baseBlobId: "remote",
      baseHash: remoteHash,
      hash,
    });
    expect(await store.getBlob("remote")).toMatchObject({ hash: remoteHash });
    return { entryId: file.entryId, revision: 4, cursor: 4 };
  });
  const { errors, conflict, getConflictPolicy, upload } = await syncPage(
    store,
    vault,
    3,
    [{ ...file, revision: 3, blobId: "remote", text: remote }],
    { policy: "prefer-remote", maxBytesInFlight: 1, commit },
  );
  expect(errors).toEqual([]);
  expect(getConflictPolicy).not.toHaveBeenCalled();
  expect(conflict).not.toHaveBeenCalled();
  expect(commit).toHaveBeenCalledOnce();
  const expected = new TextEncoder().encode(merged);
  expect(vault.bytes(file.path)).toEqual(expected);
  expect(upload).toHaveBeenCalledOnce();
  const [, blobId, ciphertext] = upload.mock.calls[0]!;
  expect(await decryptSyncBlob(TEST_VAULT_KEY, ciphertext, { blobId })).toEqual(expected);
  expect(await store.listDirtyEntries()).toEqual([]);
  expect(await getRemoteStateById(store, file.entryId)).toMatchObject({ revision: 4, blobId, hash });
});

const encode = (value: string) => new TextEncoder().encode(value);
for (const policy of [undefined, "conflict-copy", "prefer-remote"] as const) {
  it.for([
    { path: "Folder/note.md", base: encode("one\n"), local: encode("local\n"), remote: encode("remote\n") },
    {
      path: "Folder/image.png",
      base: Uint8Array.of(0, 1, 2, 3),
      local: Uint8Array.of(0, 1, 9, 3),
      remote: Uint8Array.of(0, 8, 2, 3),
    },
  ])(
    "applies " + (policy ?? "default") + " conflict policy to $path",
    async ({ path, base, local, remote }, { store }) => {
      const vault = createVaultAdapter({ [path]: local });
      await seedPendingEdit(store, base, await hashBytes(local), { entryId: "file", path });
      const hash = await hashBytes(remote);
      const { errors, conflict } = await syncPage(
        store,
        vault,
        3,
        [{ entryId: "file", path, revision: 3, blobId: "remote", hash }],
        { binary: { remote }, policy },
      );
      expect(errors).toEqual([]);
      expect(vault.bytes(path)).toEqual(remote);
      const copies = vault.conflictPaths();
      expect(copies).toHaveLength(policy === "prefer-remote" ? 0 : 1);
      if (copies.length) expect(vault.bytes(copies[0]!)).toEqual(local);
      expect(conflict).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          entryId: "file",
          reason: "local_pending_mutation",
          originalPath: path,
          conflictPath: copies[0] ?? null,
        }),
      );
      expect(await getRemoteStateById(store, "file")).toMatchObject({ revision: 3, blobId: "remote", hash });
      expect(await store.listDirtyEntries()).toEqual([]);
    },
  );
}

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
