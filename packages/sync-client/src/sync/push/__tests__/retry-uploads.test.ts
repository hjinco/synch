import { SyncEngine } from "@synch/sync-engine";
import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../../test-support/memory/in-memory-sync-store";
import { it } from "../../../test-support/memory/store-test";
import { createTestContentRuntime } from "../../../test-support/fixtures/content-runtime";
import { SyncEventRecorder } from "../../local/events/recorder";
import { queueMutation } from "../../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncRealtimeError } from "../../remote/realtime/protocol";
import type { SyncStore } from "../../store/ports";
import { createPushService, createPushSession, TEST_VAULT_KEY } from "./helpers";

describe("SyncPushService retry uploads", () => {
  it("does not re-upload a blob after a failed commit", async () => {
    const { store, hash, blobId, bytes } = await arrangePendingUpsert();
    const uploadedBlobIds: string[] = [];
    const uploadedBytes: Uint8Array[] = [];
    let failCommit = true;
    const session = createPushSession(async (mutation) => {
      if (failCommit) {
        failCommit = false;
        throw new Error("socket closed");
      }
      return { cursor: 1, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const service = createRetryUploadService(
      store,
      { "Folder/note.md": bytes },
      uploadedBlobIds,
      uploadedBytes,
    );

    await expect(service.pushPendingMutations(session)).rejects.toThrow("socket closed");
    expect(uploadedBlobIds).toEqual([blobId]);

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
      mutationsPushed: 1,
      filesCreatedOrUpdated: 1,
    });
    expect(uploadedBlobIds).toEqual([blobId]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect((await store.getBlob(blobId))?.encryptedBytes).toEqual(uploadedBytes[0]);
    expect(await store.getEntryById("entry-note")).toMatchObject({ blobId, hash, revision: 1 });

    await store.close();
  });

  it("replays the same mutation without advancing the cursor when local apply fails", async ({ store }) => {
    const { bytes } = await arrangePendingUpsert(store);
    await store.setCursor(7);
    const service = createRetryUploadService(store, { "Folder/note.md": bytes }, []);
    const attempts: string[] = [];
    const session = createPushSession(async (mutation) => {
      attempts.push(mutation.mutationId);
      return { cursor: 8, entryId: mutation.entryId, revision: 1 };
    });
    vi.spyOn(store, "applyAcceptedPushBatch").mockRejectedValueOnce(new Error("local write failed"));

    await expect(service.pushPendingMutations(session)).rejects.toThrow("local write failed");
    expect(await store.getCursor()).toBe(7);
    expect(await store.getDirtyEntryMutation("entry-note")).toMatchObject({ mutationId: "mutation-note" });

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({ mutationsPushed: 1 });
    expect(attempts).toEqual(["mutation-note", "mutation-note"]);
    expect(await store.getCursor()).toBe(8);
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("reuses the committed Markdown blob after restarting the push service", async ({ store }) => {
    const { blobId, hash, files, uploads } = await arrangeMovedNote(store);
    const restarted = createRetryUploadService(store, files, uploads);
    await expect(restarted.pushPendingMutations(createPushSession(accept))).resolves.toMatchObject({ mutationsPushed: 1 });
    expect(uploads).toEqual([blobId]);
    expect((await store.getBlob(blobId))?.hash).toBe(hash);
  });

  it.for(["blob_not_found", "blob_not_staged"])("replaces a missing committed blob on %s", async (code, { store }) => {
    const { hash, blobId, files, uploads } = await arrangeMovedNote(store);
    const service = createRetryUploadService(store, files, uploads);
    const session = createPushSession(async mutation => {
      if (mutation.blobId === blobId) throw new SyncRealtimeError(code, "missing original blob");
      return accept(mutation);
    });
    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
      mutationsPushed: 1, mutationsRequeued: 1,
    });
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).not.toBe(blobId);
    expect(await store.getRemoteStateById("entry-note")).toMatchObject({ revision: 2, blobId: uploads[1], hash });
    expect(await store.getLocalStateById("entry-note")).toMatchObject({ blobId: uploads[1], hash });
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("uploads edits made after a rename was queued", async ({ store }) => {
    const { blobId, files, uploads } = await arrangeMovedNote(store);
    files["moved.md"] = encodeUtf8("edited after rename");
    const service = createRetryUploadService(store, files, uploads);
    await service.pushPendingMutations(createPushSession(accept));
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).not.toBe(blobId);
    expect(await store.getRemoteStateById("entry-note")).toMatchObject({
      path: "moved.md", hash: await hashBytes(files["moved.md"]), blobId: uploads[1],
    });
  });

  it("keeps an edit queued while the server reports the previous blob missing", async ({ store }) => {
    const { blobId, files, uploads, recorder } = await arrangeMovedNote(store);
    const service = createRetryUploadService(store, files, uploads);
    let editedBlobId: string | null | undefined;
    const session = createPushSession(async mutation => {
      if (mutation.blobId === blobId) {
        files["moved.md"] = encodeUtf8("newer edit");
        await recorder.recordUpsert("moved.md", files["moved.md"]);
        editedBlobId = (await store.getDirtyEntryMutation("entry-note"))?.blobId;
        throw new SyncRealtimeError("blob_not_found", "missing original blob");
      }
      return accept(mutation);
    });
    await service.pushPendingMutations(session);
    expect(uploads).toEqual([blobId, editedBlobId]);
    expect(await store.getRemoteStateById("entry-note")).toMatchObject({
      hash: await hashBytes(files["moved.md"]), blobId: editedBlobId,
    });
  });

  it("re-uploads after the server reports the blob is missing", async () => {
    const { store, blobId, bytes } = await arrangePendingUpsert();
    const uploadedBlobIds: string[] = [];
    let rejectAsMissing = true;
    const session = createPushSession(async (mutation) => {
      if (rejectAsMissing) {
        rejectAsMissing = false;
        throw new SyncRealtimeError("blob_not_staged", `blob ${mutation.blobId} was not staged`);
      }
      return { cursor: 1, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const service = createRetryUploadService(store, { "Folder/note.md": bytes }, uploadedBlobIds);

    await expect(service.pushPendingMutations(session)).rejects.toMatchObject({ code: "blob_not_staged" });
    expect(uploadedBlobIds).toEqual([blobId]);

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({ mutationsPushed: 1 });
    expect(uploadedBlobIds).toEqual([blobId, blobId]);

    await store.close();
  });

  it("re-uploads every blob after a batch reports them missing", async ({ store }) => {
    const note = await arrangePendingUpsert(store, {
      entryId: "entry-note",
      mutationId: "mutation-note",
      blobId: "blob-note",
      path: "Folder/note.md",
      body: "note body",
    });
    const task = await arrangePendingUpsert(store, {
      entryId: "entry-task",
      mutationId: "mutation-task",
      blobId: "blob-task",
      path: "Folder/task.md",
      body: "task body",
    });
    const uploadedBlobIds: string[] = [];
    let rejectAsMissing = true;
    const session = createPushSession(async (mutation) => {
      if (rejectAsMissing) {
        throw new SyncRealtimeError("blob_not_staged", `blob ${mutation.blobId} was not staged`);
      }
      return {
        cursor: mutation.entryId === "entry-note" ? 1 : 2,
        entryId: mutation.entryId,
        revision: mutation.baseRevision + 1,
      };
    });
    const service = createRetryUploadService(
      store,
      { "Folder/note.md": note.bytes, "Folder/task.md": task.bytes },
      uploadedBlobIds,
    );

    await expect(service.pushPendingMutations(session)).rejects.toMatchObject({ code: "blob_not_staged" });
    expect(uploadedBlobIds).toHaveLength(2);
    expect(new Set(uploadedBlobIds)).toEqual(new Set([note.blobId, task.blobId]));

    rejectAsMissing = false;
    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({ mutationsPushed: 2 });
    expect(uploadedBlobIds.filter((blobId) => blobId === note.blobId)).toHaveLength(2);
    expect(uploadedBlobIds.filter((blobId) => blobId === task.blobId)).toHaveLength(2);
  });
});

async function accept({ entryId, baseRevision }: { entryId: string; baseRevision: number }) {
  return { cursor: baseRevision + 1, entryId, revision: baseRevision + 1 };
}

async function arrangeMovedNote(store: SyncStore) {
  const { hash, blobId, bytes } = await arrangePendingUpsert(store);
  const uploads: string[] = [];
  const service = createRetryUploadService(store, { "Folder/note.md": bytes }, uploads);
  await service.pushPendingMutations(createPushSession(accept));
  const recorder = new SyncEventRecorder({
    engine: new SyncEngine(),
    contentRuntime: createTestContentRuntime(),
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
  });
  await recorder.recordRename("Folder/note.md", "moved.md", bytes);
  return { hash, blobId, uploads, recorder, files: { "moved.md": bytes } };
}

async function arrangePendingUpsert(
  store: SyncStore = createTestSyncStore(),
  file: { entryId: string; mutationId: string; blobId: string; path: string; body: string } = {
    entryId: "entry-note",
    mutationId: "mutation-note",
    blobId: "blob-note",
    path: "Folder/note.md",
    body: "note body",
  },
) {
  const bytes = encodeUtf8(file.body);
  const hash = await hashBytes(bytes);
  await queueMutation(store, {
    mutationId: file.mutationId,
    entryId: file.entryId,
    blobId: file.blobId,
    hash,
    path: file.path,
  });
  return { store, bytes, hash, blobId: file.blobId };
}

function createRetryUploadService(
  store: SyncStore,
  files: Record<string, Uint8Array>,
  uploadedBlobIds: string[],
  uploadedBytes: Uint8Array[] = [],
) {
  return createPushService(store, {
    fileReader: {
      async readBytes(path) {
        const bytes = files[path];
        if (bytes) {
          return bytes;
        }
        throw new Error(`unexpected read for ${path}`);
      },
    },
    blobClient: {
      async uploadBlob(_vaultId, blobId, encryptedBytes) {
        uploadedBlobIds.push(blobId);
        uploadedBytes.push(encryptedBytes);
      },
    },
  });
}
