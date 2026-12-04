import { describe, expect, it } from "vitest";
import type { RemoteWriteIntent } from "../../sync/store/records";
import type { SyncStore } from "../../sync/store/ports";
import { decryptPendingMetadata, queueMutation, TEST_VAULT_KEY } from "../fixtures/sync";

// Each host supplies a fresh store and owns its teardown.
export function testSyncStore(open: () => SyncStore | Promise<SyncStore>) {
  describe("SyncStore contract", () => {
    const file = { entryId: "note", path: "note.md", blobId: "first", hash: "a" };
    const remote = { ...file, revision: 1, deleted: false, updatedAt: 1 };
    const local = { ...file, deleted: false, updatedAt: 2, localMtime: 2, localSize: 12 };

    it("keeps both sides of concurrent entry updates", async () => {
      const store = await open();
      await Promise.all([store.applyRemoteState(remote), store.applyLocalState(local)]);
      expect(await store.getEntryStateById(file.entryId)).toMatchObject({ local, remote });
      await store.clearLocalState(file.entryId);
      expect(await store.getLocalStateById(file.entryId)).toBeNull();
      expect(await store.getLocalStateByPath(file.path)).toBeNull();
      expect(await store.getRemoteStateByPath(file.path)).toEqual(remote);
    });

    it("clears only the requested mutation", async () => {
      const store = await open();
      await queueMutation(store, { ...file, mutationId: "old" });
      await queueMutation(store, { ...file, mutationId: "new" });
      await store.clearDirtyEntryByMutationId("old");
      expect(await store.getDirtyEntryMutation(file.entryId)).toMatchObject({ mutationId: "new" });
      await store.clearDirtyEntryByMutationId("new");
      expect(await store.getDirtyEntryMutation(file.entryId)).toBeNull();
    });

    it("rebases a newer edit with readable metadata when an earlier push succeeds", async () => {
      const store = await open();
      await queueMutation(store, { ...file, mutationId: "sent" });
      const sent = await store.getDirtyEntryMutation(file.entryId);
      if (!sent) throw new Error("Expected queued mutation");
      const edit = { ...file, hash: "b", blobId: "second" };
      await store.applyLocalState({ ...local, ...edit });
      await queueMutation(store, { ...edit, mutationId: "editing" });
      await store.applyAcceptedPushBatch([{
        mutation: sent, acceptedRevision: 1, acceptedAt: 1, remoteBlobId: file.blobId,
        localHash: file.hash, metadata: { path: file.path, hash: file.hash },
      }], { remoteVaultKey: TEST_VAULT_KEY });
      const pending = await store.getDirtyEntryMutation(file.entryId);
      expect(pending).toMatchObject({ baseRevision: 1, mutationId: "editing", hash: edit.hash });
      expect(await decryptPendingMetadata(pending)).toEqual({ path: edit.path, hash: edit.hash });
      expect(await store.getLocalStateById(file.entryId)).toMatchObject(edit);
      expect(await store.getRemoteStateById(file.entryId)).toMatchObject(remote);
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
      await store.textMerges.put(intent);
      expect(await store.textMerges.listEntryIds()).toEqual([file.entryId]);
      expect(await store.textMerges.get(file.entryId)).toEqual(intent);
      await store.textMerges.remove(file.entryId);
      expect(await store.textMerges.get(file.entryId)).toBeUndefined();
      expect(await store.textMerges.listEntryIds()).toEqual([]);
    });
  });
}
