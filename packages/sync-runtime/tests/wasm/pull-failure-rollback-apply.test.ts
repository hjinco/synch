import { expect, vi } from "bun:test";
import { failEntryOp } from "../support/memory/entry-ops";
import { it } from "../support/memory/store-test";
import { markEntryDirty } from "../support/entries";
import {
  createPullService,
  createVaultAdapter,
  hashText,
  seedPendingEdit,
  servePage,
} from "../support/scenarios/pull";

it("preserves both JS errors and the blocked edit when merge rebasing and notification fail", async ({ store }) => {
  const path = "Folder/note.md";
  const local = "Title\n\nlocal line\n";
  const remote = "Remote title\n\noriginal line\n";
  const adapter = createVaultAdapter({ [path]: local });
  await seedPendingEdit(store, "Title\n\noriginal line\n", await hashText(local), { path, mutationId: "mutation-note" });
  const change = { entryId: "entry-note", revision: 3, blobId: "blob-remote", path };
  const { session, blobClient } = await servePage(3, [{ ...change, body: remote }]);
  const previous = await store.getDirtyEntryMutation(change.entryId);
  if (!previous) throw new Error("Missing pending edit");
  await markEntryDirty(store, {
    ...previous, status: "blocked", blockedReason: "file_too_large",
    blockedEncryptedSizeBytes: 1024, blockedMaxFileSizeBytes: 512,
  });
  session.maxFileSizeBytes = 512;
  const original = await store.getDirtyEntryMutation(change.entryId);
  const cause = new Error("rebase failed");
  const notificationError = new Error("notification failed");
  failEntryOp(store, "markDirty", cause);
  const service = createPullService(store, adapter, {
    blobClient,
    onFileSyncFailed: () => { throw notificationError; },
  });

  const failure = service.pullOnce(session);
  await expect(failure).rejects.toHaveProperty("cause", cause);
  await expect(failure).rejects.toHaveProperty("notificationError", notificationError);
  expect(await store.getDirtyEntryMutation(change.entryId)).toEqual(original);
  expect(adapter.text(path)).toBe("Remote title\n\nlocal line\n");
  expect(await store.fileWriteJournal.listEntryIds()).toEqual([change.entryId]);

  await service.recoverPendingWrites();
  expect(await store.getDirtyEntryMutation(change.entryId)).toMatchObject({ baseRevision: 3 });
  expect(await store.fileWriteJournal.listEntryIds()).toEqual([]);
});

it.for(["completion", "cleanup"] as const)(
  "recovers an installed download after %s fails without skipping its checkpoint",
  async (phase, { store }) => {
    const vault = createVaultAdapter();
    const file = { entryId: "note", blobId: "content", path: "note.md", body: "from peer" };
    const failure = new Error(phase);
    const page = await servePage(1, [file]);
    if (phase === "cleanup") vi.spyOn(store.fileWriteJournal, "remove").mockRejectedValueOnce(failure);
    const pull = createPullService(store, vault, {
      blobClient: page.blobClient,
      onFileSyncCompleted: () => {
        if (phase === "completion") throw failure;
      },
    });

    await expect(pull.pullOnce(page.session)).rejects.toBe(failure);
    expect(vault.text(file.path)).toBe(file.body);
    expect((await store.getEntryById(file.entryId))?.revision ?? null).toBe(phase === "cleanup" ? 1 : null);
    expect(await store.fileWriteJournal.listEntryIds()).toEqual([file.entryId]);
    expect(await store.getCursor()).toBe(0);

    const retry = await servePage(1, [file]);
    await createPullService(store, vault, { blobClient: retry.blobClient }).pullOnce(retry.session);
    expect(await store.getEntryById(file.entryId)).toMatchObject({ path: file.path, revision: 1 });
    expect(await store.fileWriteJournal.listEntryIds()).toEqual([]);
    expect(await store.getCursor()).toBe(1);
    expect([...vault.files.keys()]).toEqual([file.path]);
    expect(vault.text(file.path)).toBe(file.body);
  },
);

it("keeps a file created during an atomic download and reapplies the incoming revision", async ({ store }) => {
  const vault = createVaultAdapter();
  const file = { entryId: "image", blobId: "content", path: "image.png", body: "remote image" };
  const page = await servePage(1, [file]);
  let raced = false;
  const pull = createPullService(store, {
    ...vault,
    atomicWrites: true,
    async writeBytesIfAbsent(path, bytes) {
      if (path === file.path && !raced) {
        raced = true;
        await vault.writeText(path, "local image");
        return false;
      }
      if (vault.files.has(path)) return false;
      await vault.writeBinary(path, bytes);
      return true;
    },
  }, { blobClient: page.blobClient });
  await pull.pullOnce(page.session);
  expect(raced).toBe(true);
  expect(vault.text(file.path)).toBe(file.body);
  expect(vault.conflictPaths().map((path) => vault.text(path))).toEqual(["local image"]);
  expect(await store.getCursor()).toBe(1);
  expect(await store.fileWriteJournal.listEntryIds()).toEqual([]);
});

it("conditionally replaces a large Markdown file without copying its body into Wasm memory", async ({ store }) => {
  const { initSync, wasmBase64 } = await import("../../src/wasm/bindings.js");
  const { memory } = initSync({ module: Buffer.from(wasmBase64, "base64") });
  const vault = createVaultAdapter();
  const file = { entryId: "note", path: "large.md", blobId: "base", body: "base" };
  const replace = vi.fn(async (path: string, expected: string | Uint8Array, text: string) => {
    expect(expected).toEqual(new TextEncoder().encode("base"));
    await vault.writeText(path, text);
    return true;
  });
  const adapter = { ...vault, atomicWrites: true, writeTextIfUnchanged: replace };
  const base = await servePage(1, [{ ...file, revision: 1 }]);
  await createPullService(store, adapter, { blobClient: base.blobClient }).pullOnce(base.session);

  const body = "가나다🙂".repeat(1_000_000);
  const next = await servePage(2, [{ ...file, revision: 2, blobId: "next", body }]);
  const before = memory.buffer.byteLength;
  await createPullService(store, adapter, { blobClient: next.blobClient }).pullOnce(next.session);
  expect(memory.buffer.byteLength - before).toBeLessThan(4 * 1024 * 1024);
  expect(replace).toHaveBeenCalledOnce();
  expect(vault.text(file.path)).toBe(body);
  expect(await store.getCursor()).toBe(2);
});
