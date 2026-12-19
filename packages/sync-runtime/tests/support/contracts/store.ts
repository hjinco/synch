import { pushWithConcurrentEdit } from "../fixtures/acceptance";
import { describe, expect, it, vi } from "bun:test";
import type { RemoteWriteIntent, SyncStore } from "@synch/sync-runtime/store";
import { decryptPendingMetadata, queueMutation, TEST_VAULT_KEY } from "../fixtures/sync";
import { applyLocalState, applyReconcileEntryUpdates, applyRemoteState, clearDirtyEntryByMutationId, clearLocalState, clearRemoteState, commitPushEntries, getEntryStateById, getLocalStateById, getLocalStateByPath, getRemoteStateById, getRemoteStateByPath, readPushEntries } from "../entries";

// Each host supplies a fresh store and owns its teardown.
export function testSyncStore(open: () => SyncStore | Promise<SyncStore>) {
  describe("SyncStore contract", () => {
    const file = { entryId: "note", path: "note.md", blobId: "first", hash: "a" };
    const remote = { ...file, revision: 1, deleted: false, updatedAt: 1 };
    const local = { ...file, deleted: false, updatedAt: 2, localMtime: 2, localSize: 12 };

    it("reports an empty snapshot explicitly", async () => {
      const store = await open();
      const visit = vi.fn();
      await store.scanEntries("reconcile", visit);
      expect(visit).toHaveBeenCalledExactlyOnceWith("[]", 0);
    });

    it("orders the entire snapshot by primary key before splitting it into pages", async () => {
      const store = await open();
      const ids = Array.from({ length: 501 }, (_, i) => String(i).padStart(3, "0"));
      await applyReconcileEntryUpdates(store, ids.map(entryId => ({
        entryId, local: { ...local, entryId, path: entryId + ".md" },
      })).reverse());
      const seen: string[] = [];
      await store.scanEntries("reconcile", (json, total) => {
        expect(total).toBe(ids.length);
        const page = JSON.parse(json) as { entryId: string }[];
        seen.push(...page.map(row => row.entryId));
      });
      expect(seen).toEqual(ids);
    });

    it("omits empty pending fields on clean pages and preserves edits on mixed pages", async () => {
      const store = await open();
      await applyLocalState(store, { ...local, localMtime: 12.25 });
      const scan = async () => {
        const rows: Record<string, unknown>[] = [];
        await store.scanEntries("reconcile", json => rows.push(...JSON.parse(json)));
        return rows;
      };
      const [clean] = await scan();
      expect(clean).toMatchObject({ entryId: file.entryId, localMtime: 12.25, dirty: false });
      expect(clean).not.toHaveProperty("pendingMutationId");
      expect(clean).not.toHaveProperty("pendingEncryptedMetadata");
      await queueMutation(store, { ...file, entryId: "edited", mutationId: "edit", path: "edit.md" });
      const mixed = await scan();
      expect(mixed).toHaveLength(2);
      expect(mixed.find(row => row.entryId === "edited")).toMatchObject({
        dirty: true, pendingMutationId: "edit", pendingEncryptedMetadata: expect.any(String),
      });
      expect(mixed.find(row => row.entryId === file.entryId)).toMatchObject(clean);
    });

    it("pages only size warnings in queue order after exclusions", async () => {
      const store = await open();
      await applyReconcileEntryUpdates(store, ["path", "early", "b", "a"].map((entryId, index) => ({
        entryId,
        dirty: {
          entryId, op: "upsert", mutationId: entryId, baseRevision: 0, blobId: entryId,
          hash: "hash", encryptedMetadata: "opaque", createdAt: Math.min(2, index),
          status: "blocked", blockedReason: index === 0 ? "incompatible_path" : "file_too_large",
        },
      })));
      const rows = await store.readEntries([
        { sizeBlocked: { limit: 2, exclude: [] } },
        { sizeBlocked: { limit: 1, exclude: ["early", "a"] } },
        { pending: { limit: 1, exclude: [] } },
      ]);
      expect(rows.map(page => page.map(row => row.entryId))).toEqual([["early", "a"], ["b"], []]);
    });

    it("keeps both sides of concurrent entry updates", async () => {
      const store = await open();
      await Promise.all([applyRemoteState(store, remote), applyLocalState(store, local)]);
      expect(await getEntryStateById(store, file.entryId)).toMatchObject({ local, remote });
      await clearLocalState(store, file.entryId);
      expect(await getLocalStateById(store, file.entryId)).toBeNull();
      expect(await getLocalStateByPath(store, file.path)).toBeNull();
      expect(await getRemoteStateByPath(store, file.path)).toEqual(remote);
    });

    it("keeps the previous file and pending edit when a later update lacks its required base", async () => {
      const store = await open();
      await applyLocalState(store, local);
      await queueMutation(store, { ...file, mutationId: "existing" });
      const before = await getEntryStateById(store, file.entryId);
      await expect(applyReconcileEntryUpdates(store, [
        { entryId: file.entryId, local: { ...local, path: "moved.md" }, clearDirty: true },
        { entryId: "other", requireBaseBlob: true, dirty: {
          entryId: "other", mutationId: "queued", op: "upsert", baseRevision: 1,
          baseBlobId: "missing", baseHash: "original", blobId: "next", hash: "next",
          encryptedMetadata: "opaque", createdAt: 1,
        } },
      ])).rejects.toThrow("requires cached base blob");
      expect(await getEntryStateById(store, file.entryId)).toEqual(before);
      expect(await getEntryStateById(store, "other")).toBeNull();
    });

    it("swaps two local paths in one batch without changing progress", async () => {
      const store = await open();
      const first = { ...remote, localMtime: null, localSize: null };
      const second = { ...first, entryId: "other", path: "other.md" };
      await store.upsertEntry(first);
      await store.upsertEntry(second);
      const counts = await store.countSyncProgress();
      await applyReconcileEntryUpdates(store, [
        { entryId: first.entryId, local: { ...first, path: second.path } },
        { entryId: second.entryId, local: { ...second, path: first.path } },
      ]);
      expect((await getLocalStateByPath(store, first.path))?.entryId).toBe(second.entryId);
      expect((await getLocalStateByPath(store, second.path))?.entryId).toBe(first.entryId);
      expect((await getRemoteStateByPath(store, first.path))?.entryId).toBe(first.entryId);
      expect(await store.countSyncProgress()).toEqual(counts);
    });

    it("keeps a record until neither side nor a pending edit remains", async () => {
      const store = await open();
      await applyRemoteState(store, remote);
      await applyLocalState(store, local);
      await clearRemoteState(store, file.entryId);
      expect(await getRemoteStateById(store, file.entryId)).toBeNull();
      expect(await store.getEntryByPath(file.path)).toMatchObject({ entryId: file.entryId, revision: 0 });
      await applyRemoteState(store, remote);
      await applyLocalState(store, { ...local, path: "moved.md" });
      // The remote path no longer resolves once a local rename displaces it.
      expect(await store.getEntryByPath(file.path)).toBeNull();
      await clearLocalState(store, file.entryId);
      await clearRemoteState(store, file.entryId);
      expect(await getEntryStateById(store, file.entryId)).toBeNull();
    });

    it("clears only the requested mutation", async () => {
      const store = await open();
      await queueMutation(store, { ...file, mutationId: "old" });
      await queueMutation(store, { ...file, mutationId: "new" });
      await clearDirtyEntryByMutationId(store, "old");
      expect(await store.getDirtyEntryMutation(file.entryId)).toMatchObject({ mutationId: "new" });
      await clearDirtyEntryByMutationId(store, "new");
      expect(await store.getDirtyEntryMutation(file.entryId)).toBeNull();
    });

    it("transfers a remote path atomically without losing the former owner's pending move", async () => {
      const store = await open();
      await applyRemoteState(store, remote);
      await applyLocalState(store, { ...local, path: "moved.md" });
      await queueMutation(store, { ...file, path: "moved.md", mutationId: "move", baseRevision: 1 });
      const former = await getEntryStateById(store, file.entryId);
      if (!former) throw new Error("Expected former owner");
      const replacement = { ...local, entryId: "replacement" };
      await applyLocalState(store, replacement);
      const [expected] = await readPushEntries(store, [replacement.entryId]);
      if (!expected) throw new Error("Expected replacement");
      const nextRemote = { ...remote, entryId: replacement.entryId };
      const next = { ...expected, remote: nextRemote, base: nextRemote };
      const before = await store.countSyncProgress();
      expect(await commitPushEntries(store, [{ expected: null, next, blob: null }])).toBe(false);
      expect(await getRemoteStateByPath(store, file.path)).toEqual(remote);
      expect(await store.countSyncProgress()).toEqual(before);
      expect(await commitPushEntries(store, [{ expected, next, blob: null }])).toBe(true);
      expect(await getRemoteStateByPath(store, file.path)).toEqual(nextRemote);
      expect(await getEntryStateById(store, file.entryId)).toEqual({
        ...former, remote: { ...remote, path: null },
      });
    });

    it("rejects the entire batch if a local edit changes after the snapshot", async () => {
      const store = await open();
      await applyLocalState(store, local);
      const [expected] = await readPushEntries(store, [file.entryId]);
      if (!expected) throw new Error("Expected local entry");
      const newer = { ...local, localMtime: local.localMtime + 1 };
      await applyLocalState(store, newer);
      const progress = await store.countSyncProgress();
      const other = { entryId: "other", path: "other.md" };
      const committed = await commitPushEntries(store, [
        {
          expected: null,
          next: {
            entryId: other.entryId, local: null, dirty: null,
            remote: { ...remote, ...other }, base: { ...expected.base, entryId: other.entryId },
          },
          blob: { blobId: "cached", hash: null, encryptedBytes: new Uint8Array([1]), cachedAt: 1 },
        },
        { expected, next: { ...expected, remote }, blob: null },
      ]);
      expect(committed).toBe(false);
      expect(await getEntryStateById(store, other.entryId)).toBeNull();
      expect(await store.getBlob("cached")).toBeNull();
      expect(await getEntryStateById(store, file.entryId)).toEqual({ ...expected, local: newer });
      expect(await store.countSyncProgress()).toEqual(progress);
    });

    it("retries and rebases an edit made between preparing and committing an acknowledgement", async () => {
      const store = await open();
      const edit = { ...file, hash: "b", blobId: "second" };
      let attempts = 0;
      const transact = store.transactEntries.bind(store);
      const spy = vi.spyOn(store, "transactEntries").mockImplementation(async (reads, decide) => {
        if (reads.op === "commitPush" && ++attempts === 1) {
          await applyLocalState(store, { ...local, ...edit });
          await queueMutation(store, { ...edit, mutationId: "editing" });
        }
        return transact(reads, decide);
      });
      const { hash } = await pushWithConcurrentEdit(store, TEST_VAULT_KEY, { ...file, baseRevision: 0 }, async () => {});
      spy.mockRestore();
      expect(attempts).toBe(2);
      const pending = await store.getDirtyEntryMutation(file.entryId);
      expect(pending).toMatchObject({ baseRevision: 1, mutationId: "editing", hash: edit.hash });
      expect(await decryptPendingMetadata(pending)).toEqual({ path: edit.path, hash: edit.hash });
      expect(await getLocalStateById(store, file.entryId)).toMatchObject(edit);
      expect(await getRemoteStateById(store, file.entryId)).toMatchObject({ ...remote, hash, updatedAt: expect.any(Number) });
    });

    it("persists a checkpoint on the active connection", async () => {
      const store = await open();
      const localVaultId = await store.readLocalVaultId();
      await store.writeSyncConnection({ localVaultId, remoteVaultId: "vault", lastPulledCursor: 3 });
      await store.setCursor(7);
      expect(await store.getCursor()).toBe(7);
      expect(await store.readSyncConnection()).toEqual({ localVaultId, remoteVaultId: "vault", lastPulledCursor: 7 });
    });

    it("retains an interrupted download until explicitly removed", async () => {
      const store = await open();
      const intent: RemoteWriteIntent = {
        kind: "download", entryId: file.entryId, path: file.path, revision: 1, remoteUpdatedAt: 1,
        journalId: "install", createdAt: 1, source: null, target: { blobId: "first", hash: "a", ciphertext: "YQ==" },
        pendingMutationId: null,
      };
      await store.fileWriteJournal.put(intent);
      expect(await store.fileWriteJournal.listEntryIds()).toEqual([file.entryId]);
      expect(await store.fileWriteJournal.get(file.entryId)).toEqual(intent);
      await store.fileWriteJournal.remove(file.entryId);
      expect(await store.fileWriteJournal.get(file.entryId)).toBeUndefined();
      expect(await store.fileWriteJournal.listEntryIds()).toEqual([]);
    });
  });
}
