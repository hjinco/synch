import { describe, expect, vi } from "vitest";
import { failEntryOp } from "../../test-support/memory/entry-ops";
import { it } from "../../test-support/memory/store-test";
import { SyncEventGate } from "../../vault/event-gate";
import type { SyncStore } from "../../store/ports";
import {
  createPullService,
  createVaultAdapter,
  hashText,
  remotePage,
  seedPendingEdit,
  servePage,
} from "../../test-support/scenarios/pull";
import { getRemoteStateById, markEntryDirty } from "../../test-support/entries";

const path = "Folder/note.md";
const localBody = "Title\n\nlocal line\n";
const cleanMerge = "Remote title\n\noriginal line\n";
const mergedBody = "Remote title\n\nlocal line\n";

async function pendingMerge(store: SyncStore) {
  const localHash = await hashText(localBody);
  const adapter = createVaultAdapter({ [path]: localBody });
  await seedPendingEdit(store, "Title\n\noriginal line\n", localHash, { path, mutationId: "mutation-note" });
  const change = { entryId: "entry-note", revision: 3, blobId: "blob-remote", path };
  const { session, blobClient } = await servePage(3, [{ ...change, body: cleanMerge }]);
  const replay = () => remotePage(3, [{ ...change, text: cleanMerge }]);
  return { adapter, localHash, session, blobClient, replay };
}

async function expectOriginalPendingEdit(store: SyncStore, localHash: string) {
  expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
    path,
    revision: 2,
    blobId: "blob-base",
  });
  expect(await store.getDirtyEntryMutation("entry-note")).toMatchObject({
    mutationId: "mutation-note",
    entryId: "entry-note",
    baseRevision: 2,
    blobId: "blob-local",
    hash: localHash,
  });
}

describe("Pull failure rollback: apply", () => {
  it("keeps the pending edit when the host fails to write a clean merge", async ({ store }) => {
    const { adapter, localHash, session, blobClient } = await pendingMerge(store);
    vi.spyOn(adapter, "writeText").mockRejectedValueOnce(new Error("simulated merge write failure"));
    const service = createPullService(store, adapter, { blobClient });

    await expect(service.pullOnce(session)).rejects.toThrow("simulated merge write failure");
    expect(adapter.text(path)).toBe(localBody);
    await expectOriginalPendingEdit(store, localHash);
  });

  it("restores the full blocked mutation and releases file suppression when rebasing fails", async ({ store }) => {
    const { adapter, localHash, session, blobClient } = await pendingMerge(store);
    const previous = await store.getDirtyEntryMutation("entry-note");
    if (!previous) throw new Error("Missing pending edit");
    await markEntryDirty(store, {
      ...previous, status: "blocked", blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: 1024, blockedMaxFileSizeBytes: 512,
    });
    // Keep the mutation blocked when the scheduler negotiates the file limit.
    session.maxFileSizeBytes = 512;
    const original = await store.getDirtyEntryMutation("entry-note");
    const eventGate = new SyncEventGate();
    failEntryOp(store, "markDirty", () => {
      expect(eventGate.isSuppressed(path)).toBe(true);
      throw new Error("simulated dirty rebase failure");
    });
    const service = createPullService(store, adapter, { blobClient, eventGate });

    await expect(service.pullOnce(session)).rejects.toThrow("simulated dirty rebase failure");
    expect(eventGate.isSuppressed(path)).toBe(false);
    expect(adapter.text(path)).toBe(mergedBody);
    expect(await store.getDirtyEntryMutation("entry-note")).toEqual(original);
    await expectOriginalPendingEdit(store, localHash);
  });

  it("restores the original pending edit even if reporting the failure throws", async ({ store }) => {
    const { adapter, localHash, session, blobClient, replay } = await pendingMerge(store);
    failEntryOp(store, "markDirty", new Error("rebase failed"));
    const service = createPullService(store, adapter, {
      blobClient,
      onFileSyncFailed: () => { throw new Error("notification failed"); },
    });

    await expect(service.pullOnce(session)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "rebase failed" }),
      notificationError: expect.objectContaining({ message: "notification failed" }),
    });
    await expectOriginalPendingEdit(store, localHash);
    expect(adapter.text(path)).toBe(mergedBody);
    expect(await store.textMerges.listEntryIds()).toEqual(["entry-note"]);

    await service.pullOnce(await replay());
    expect(await store.getDirtyEntryMutation("entry-note")).toMatchObject({ baseRevision: 3 });
    expect(await store.textMerges.listEntryIds()).toEqual([]);
  });
});
