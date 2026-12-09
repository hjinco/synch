import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createBytesInFlightBudget } from "../../content/content-runtime";
import { createSyncCryptoContext, encryptedSyncBlobSize } from "../../crypto/crypto";
import { testEvents } from "../../test-support/events";
import { queueMutation } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncRealtimeError } from "../../realtime-contracts";
import type { SyncStore } from "../../store/ports";
import { createPushService, createPushSession, pushAcrossReconnects, TEST_VAULT_KEY } from "./helpers";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

describe("Push retry uploads", () => {
  it("cancels a Rust upload waiting behind a JavaScript reservation before reading the vault", async ({ store }) => {
    const { bytes } = await arrangePendingUpsert(store);
    const budget = createBytesInFlightBudget(4096);
    const contentRuntime = createTestContentRuntime({ byteBudget: budget });
    const readBytes = vi.fn(async () => bytes);
    const service = createPushService(store, {
      contentRuntime,
      fileReader: { readBytes },
      blobClient: { uploadBlob: async () => {} },
    });
    const held = await budget.reserveExclusive();
    const reason = new Error("vault closed");
    try {
      const push = service.pushNow(createPushSession(accept));
      await vi.waitFor(() => expect(budget.pendingReservations).toBe(1));
      budget.dispose(reason);
      await expect(push).rejects.toBe(reason);
      expect(readBytes).not.toHaveBeenCalled();
      expect(budget.pendingReservations).toBe(0);
      expect(await store.getDirtyEntryMutation("entry-note")).toMatchObject({ mutationId: "mutation-note" });
    } finally {
      held.release();
    }
    expect(budget.bytesInFlight).toBe(0);
  });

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

    const attempt = pushAcrossReconnects(service, session);
    await expect(attempt()).rejects.toThrow("socket closed");
    expect(uploadedBlobIds).toEqual([blobId]);

    await attempt();
    expect(uploadedBlobIds).toEqual([blobId]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect((await store.getBlob(blobId))?.encryptedBytes).toEqual(uploadedBytes[0]);
    expect(await store.getEntryById("entry-note")).toMatchObject({ blobId, hash, revision: 1 });

    await store.close();
  });

  it("reclaims ciphertext across a shared budget and releases only the closing runtime's cache", async ({ store }) => {
    const { bytes } = await arrangePendingUpsert(store);
    const budget = createBytesInFlightBudget(4096);
    const contentRuntime = createTestContentRuntime({ byteBudget: budget });
    const size = encryptedSyncBlobSize(bytes.length);
    const service = createPushService(store, {
      contentRuntime,
      fileReader: { readBytes: async () => bytes },
      blobClient: { uploadBlob: async () => {} },
    });
    const errors: unknown[] = [];
    const open = () => service.openLoop(createPushSession(async () => { throw new Error("offline"); }), {
      onError: error => errors.push(error),
    });
    const first = open();
    const second = open();
    try {
      for (const loop of [first, second]) {
        await loop.start();
        await loop.pushNow();
        loop.stop();
      }
      expect(errors).toEqual([new Error("offline"), new Error("offline")]);
      expect(budget.bytesInFlight).toBe(2 * size);
      await first.schedule.dispose();
      expect(budget.bytesInFlight).toBe(size);
      const exclusive = await contentRuntime.reserveExclusive();
      expect(budget.bytesInFlight).toBe(4097);
      exclusive.release();
      expect(budget.bytesInFlight).toBe(0);
    } finally {
      await Promise.all([first.schedule.dispose(), second.schedule.dispose()]);
    }
  });

  it("regenerates a decryptable Markdown base after eviction without uploading again", async ({ store }) => {
    const { bytes, blobId } = await arrangePendingUpsert(store);
    const runtime = createTestContentRuntime();
    const uploadBlob = vi.fn(async () => {});
    const service = createPushService(store, {
      contentRuntime: runtime, fileReader: { readBytes: async () => bytes }, blobClient: { uploadBlob },
    });
    const commit = vi.fn(accept).mockRejectedValueOnce(new Error("offline"));
    const attempt = pushAcrossReconnects(service, createPushSession(commit));
    await expect(attempt()).rejects.toThrow("offline");
    (await runtime.reserveExclusive()).release();
    await attempt();
    expect(uploadBlob).toHaveBeenCalledOnce();
    const base = await store.getBlob(blobId);
    if (!base) throw new Error("Missing merge base");
    const crypto = createSyncCryptoContext(TEST_VAULT_KEY);
    try {
      expect(await crypto.decryptBlob(base.encryptedBytes, { blobId })).toEqual(bytes);
    } finally {
      crypto.dispose();
    }
  });

  it("releases failed uploads and rechecks the exact encrypted limit on a staged retry", async ({ store }) => {
    const { bytes, blobId } = await arrangePendingUpsert(store, {
      entryId: "binary", mutationId: "edit", blobId: "binary-blob", path: "file.bin", body: "data",
    });
    const budget = createBytesInFlightBudget();
    const uploadBlob = vi.fn(async () => {}).mockRejectedValueOnce(new Error("upload failed"));
    const service = createPushService(store, {
      contentRuntime: createTestContentRuntime({ byteBudget: budget }),
      fileReader: { readBytes: async () => bytes }, blobClient: { uploadBlob },
    });
    const session = createPushSession(async () => {
      expect(budget.bytesInFlight).toBeGreaterThan(0);
      throw new Error("commit failed");
    });
    session.maxFileSizeBytes = encryptedSyncBlobSize(bytes.length);
    const attempt = pushAcrossReconnects(service, session);
    await expect(attempt()).rejects.toThrow("upload failed");
    expect(budget.bytesInFlight).toBe(0);
    await expect(attempt()).rejects.toThrow("commit failed");
    expect(budget.bytesInFlight).toBe(0);
    session.maxFileSizeBytes--;
    await attempt();
    expect(await store.getDirtyEntryMutation("binary")).toMatchObject({ status: "blocked" });
    expect(await store.getBlob(blobId)).toBeNull();
    expect(uploadBlob).toHaveBeenCalledTimes(2);
    expect(budget.bytesInFlight).toBe(0);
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
    const transact = store.transactEntries.bind(store);
    let failed = false;
    vi.spyOn(store, "transactEntries").mockImplementation(async (reads, decide) => {
      if (reads.op === "commitPush" && !failed) {
        failed = true;
        throw new Error("local write failed");
      }
      return await transact(reads, decide);
    });

    const attempt = pushAcrossReconnects(service, session);
    await expect(attempt()).rejects.toThrow("local write failed");
    expect(await store.getCursor()).toBe(7);
    expect(await store.getDirtyEntryMutation("entry-note")).toMatchObject({ mutationId: "mutation-note" });

    await attempt();
    expect(attempts).toEqual(["mutation-note", "mutation-note"]);
    expect(await store.getCursor()).toBe(8);
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("reuses the committed Markdown blob after restarting the push service", async ({ store }) => {
    const { blobId, hash, files, uploads } = await arrangeMovedNote(store);
    const restarted = createRetryUploadService(store, files, uploads);
    await restarted.pushNow(createPushSession(accept));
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
    await service.pushNow(session);
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).not.toBe(blobId);
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({ revision: 2, blobId: uploads[1], hash });
    expect(await getLocalStateById(store, "entry-note")).toMatchObject({ blobId: uploads[1], hash });
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("uploads edits made after a rename was queued", async ({ store }) => {
    const { blobId, files, uploads } = await arrangeMovedNote(store);
    files["moved.md"] = encodeUtf8("edited after rename");
    const service = createRetryUploadService(store, files, uploads);
    await service.pushNow(createPushSession(accept));
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).not.toBe(blobId);
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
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
        await recorder.edit("moved.md", files["moved.md"]);
        editedBlobId = (await store.getDirtyEntryMutation("entry-note"))?.blobId;
        throw new SyncRealtimeError("blob_not_found", "missing original blob");
      }
      return accept(mutation);
    });
    await service.pushNow(session);
    expect(uploads).toEqual([blobId, editedBlobId]);
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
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

    const attempt = pushAcrossReconnects(service, session);
    await expect(attempt()).rejects.toMatchObject({ code: "blob_not_staged" });
    expect(uploadedBlobIds).toEqual([blobId]);

    await attempt();
    expect(await store.listDirtyEntries()).toEqual([]);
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

    const attempt = pushAcrossReconnects(service, session);
    await expect(attempt()).rejects.toMatchObject({ code: "blob_not_staged" });
    expect(uploadedBlobIds).toHaveLength(2);
    expect(new Set(uploadedBlobIds)).toEqual(new Set([note.blobId, task.blobId]));

    rejectAsMissing = false;
    await attempt();
    expect(await store.listDirtyEntries()).toEqual([]);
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
  await service.pushNow(createPushSession(accept));
  const recorder = testEvents({
    contentRuntime: createTestContentRuntime(),
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
  });
  await recorder.rename("Folder/note.md", "moved.md", bytes);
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
