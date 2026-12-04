import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../../test-support/memory/in-memory-sync-store";
import { it } from "../../../test-support/memory/store-test";
import { queueMutation } from "../../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncRealtimeError } from "../../remote/realtime/protocol";
import type { SyncStore } from "../../store/ports";
import { createPushService, createPushSession } from "./helpers";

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

  it("forgets a blob after its commit is accepted", async () => {
    const { store, blobId, bytes, hash } = await arrangePendingUpsert();
    const uploadedBlobIds: string[] = [];
    const session = createPushSession(async (mutation) => ({
      cursor: mutation.baseRevision + 1,
      entryId: mutation.entryId,
      revision: mutation.baseRevision + 1,
    }));
    const service = createRetryUploadService(store, { "Folder/note.md": bytes }, uploadedBlobIds);

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({ mutationsPushed: 1 });
    expect(uploadedBlobIds).toEqual([blobId]);

    await queueMutation(store, {
      mutationId: "mutation-note-replay",
      entryId: "entry-note",
      baseRevision: 1,
      baseBlobId: blobId,
      baseHash: hash,
      blobId,
      hash,
      createdAt: 2,
      path: "Folder/note.md",
    });

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({ mutationsPushed: 1 });
    expect(uploadedBlobIds).toEqual([blobId, blobId]);

    await store.close();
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
