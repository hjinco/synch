import { describe, expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { createTestContentRuntime, holdFileRead } from "../../test-support/fixtures/content-runtime";
import { decryptSyncBlob, encryptedSyncBlobSize } from "../../test-support/crypto";
import { testEvents } from "../../test-support/events";
import { queueMutation } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncRealtimeError } from "../../realtime-contracts";
import type { SyncStore } from "../../store/ports";
import { createPushService, createPushSession, pushAcrossReconnects, readFiles, TEST_VAULT_KEY } from "./helpers";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

describe("Push retry uploads", () => {
  it("keeps the edit queued when disposal cancels an upload waiting for memory", async ({ store }) => {
    const { bytes } = await arrangePendingUpsert(store);
    const runtime = createTestContentRuntime({ maxBytesInFlight: 1 });
    const getFileSize = vi.fn(async () => bytes.length);
    const readBytes = vi.fn(async () => bytes);
    const service = createPushService(store, {
      contentRuntime: runtime,
      fileReader: { getFileSize, readBytes },
      blobClient: { uploadBlob: async () => {} },
    });
    const release = await holdFileRead(runtime);
    try {
      const push = service.pushNow(createPushSession(accept));
      await vi.waitFor(() => expect(getFileSize).toHaveBeenCalled());
      await runtime.dispose();
      await expect(push).rejects.toThrow("budget was disposed");
      expect(readBytes).not.toHaveBeenCalled();
      expect(await store.getDirtyEntryMutation("entry-note")).toMatchObject({ mutationId: "mutation-note" });
    } finally {
      await release();
    }
  });

  it.for([false, true])("persists a decryptable merge base across reconnects (evicted=%s)", async (evict, { store }) => {
    const { bytes, blobId } = await arrangePendingUpsert(store);
    const runtime = createTestContentRuntime({ maxBytesInFlight: 4096 });
    const uploadBlob = vi.fn(async (_vault: string, _id: string, _bytes: Uint8Array) => {});
    const service = createPushService(store, {
      contentRuntime: runtime, fileReader: { readBytes: async () => bytes }, blobClient: { uploadBlob },
    });
    const offline = new Error("offline");
    const commit = vi.fn(accept).mockRejectedValueOnce(offline);
    const attempt = pushAcrossReconnects(service, createPushSession(commit));
    await expect(attempt()).rejects.toBe(offline);
    if (evict) await runtime.hashFile("pressure.bin", 4096, async () => new Uint8Array(4096));
    await attempt();
    expect(uploadBlob).toHaveBeenCalledOnce();
    const base = await store.getBlob(blobId);
    if (!base) throw new Error("Missing merge base");
    if (!evict) expect(base.encryptedBytes).toEqual(uploadBlob.mock.calls[0]![2]);
    await expect(decryptSyncBlob(TEST_VAULT_KEY, base.encryptedBytes, { blobId })).resolves.toEqual(bytes);
  });

  it("releases failed uploads and rechecks the exact encrypted limit on a staged retry", async ({ store }) => {
    const { bytes, blobId } = await arrangePendingUpsert(store, {
      entryId: "binary", mutationId: "edit", blobId: "binary-blob", path: "file.bin", body: "data",
    });
    const failure = new Error("upload failed");
    const uploadBlob = vi.fn(async () => {}).mockRejectedValueOnce(failure);
    const service = createPushService(store, {
      contentRuntime: createTestContentRuntime({ maxBytesInFlight: 1 }),
      fileReader: { readBytes: async () => bytes }, blobClient: { uploadBlob },
    });
    const session = createPushSession(async () => {
      throw new Error("commit failed");
    });
    session.maxFileSizeBytes = encryptedSyncBlobSize(bytes.length);
    const attempt = pushAcrossReconnects(service, session);
    await expect(attempt()).rejects.toBe(failure);
    await expect(attempt()).rejects.toThrow("commit failed");
    session.maxFileSizeBytes--;
    await attempt();
    expect(await store.getDirtyEntryMutation("binary")).toMatchObject({ status: "blocked" });
    expect(await store.getBlob(blobId)).toBeNull();
    expect(uploadBlob).toHaveBeenCalledTimes(2);
  });

  it("surfaces the store error if a commit cannot be saved through Wasm", async ({ store }) => {
    const { bytes } = await arrangePendingUpsert(store);
    const service = createRetryUploadService(store, { "Folder/note.md": bytes }, []);
    const attempt = pushAcrossReconnects(service, createPushSession(accept));
    const failure = new Error("local write failed");
    const transact = store.transactEntries.bind(store);
    const spy = vi.spyOn(store, "transactEntries").mockImplementation(async (reads, decide) => {
      if (reads.op === "commitPush") throw failure;
      return transact(reads, decide);
    });
    await expect(attempt()).rejects.toBe(failure);
    expect(await store.getCursor()).toBe(0);
    spy.mockRestore();
    await attempt();
    expect(await store.getCursor()).toBe(1);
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

  it("propagates a missing staged blob through the session and retries the batch", async ({ store }) => {
    const bytes = encodeUtf8("body");
    const hash = await hashBytes(bytes);
    for (const id of ["one", "two"]) {
      await queueMutation(store, { entryId: id, mutationId: id, blobId: id, path: id + ".md", hash });
    }
    const uploads: string[] = [];
    const service = createRetryUploadService(store, { "one.md": bytes, "two.md": bytes }, uploads);
    let missing = true;
    const attempt = pushAcrossReconnects(service, createPushSession(async mutation => {
      if (missing) throw new SyncRealtimeError("blob_not_staged", "missing blob");
      return { cursor: mutation.entryId === "one" ? 1 : 2, entryId: mutation.entryId, revision: 1 };
    }));
    await expect(attempt()).rejects.toMatchObject({ code: "blob_not_staged" });
    expect(uploads.slice().sort()).toEqual(["one", "two"]);
    missing = false;
    await attempt();
    expect(uploads.sort()).toEqual(["one", "one", "two", "two"]);
    expect(await store.listDirtyEntries()).toEqual([]);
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
  store: SyncStore,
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
  return { bytes, hash, blobId: file.blobId };
}

function createRetryUploadService(
  store: SyncStore,
  files: Record<string, Uint8Array>,
  uploadedBlobIds: string[],
) {
  return createPushService(store, {
    fileReader: readFiles(files),
    blobClient: { async uploadBlob(_vaultId, blobId) { uploadedBlobIds.push(blobId); } },
  });
}
