import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { decryptPendingMetadata, queueMutation, queueNewFile, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { encryptedSyncBlobSize } from "../../crypto/crypto";
import { SyncBlobUploadError } from "../../remote/transfer/blob-client";
import type { CommitMutationPayload } from "../../realtime-contracts";
import { createPushService, createPushSession, pushResult, readFiles } from "./helpers";
import { applyLocalState, applyRemoteState, getLocalStateById, getRemoteStateById, markEntryDirty, replaceDirtyEntry } from "../../test-support/entries";

describe("Push drain: limits", () => {
  it("blocks upserts whose encrypted blob exceeds the server file size limit", async ({ store }) => {
    const bytes = encodeUtf8("new body");
    const hash = await queueNewFile(store, "too-large", bytes);

    const session = createPushSession(async () => {
      throw new Error("oversized mutation should not be committed");
    });
    session.maxFileSizeBytes = 1;
    const uploadBlob = vi.fn(async () => {});
    const onBlockedSyncFilesChange = vi.fn();
    const service = createPushService(store, {
      fileReader: readFiles({ "Folder/too-large.md": bytes }),
      blobClient: { uploadBlob },
      onBlockedSyncFilesChange,
    });

    await expect(service.pushPendingMutations(session)).resolves.toEqual(pushResult());
    expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(1);
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getDirtyEntryMutation("entry-too-large")).toMatchObject({
      mutationId: "mutation-too-large",
      status: "blocked",
      blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: expect.any(Number),
      blockedMaxFileSizeBytes: 1,
    });
    expect(await store.getEntryById("entry-too-large")).toMatchObject({
      entryId: "entry-too-large",
      path: "Folder/too-large.md",
      hash,
    });
  });

  it("blocks a known oversized file before reading and retries it after a plan change", async ({ store }) => {
    const bytes = encodeUtf8("payload");
    await queueNewFile(store, "preflight", bytes);
    const local = await getLocalStateById(store, "entry-preflight");
    if (!local) throw new Error("Missing local file");
    await applyLocalState(store, { ...local, localMtime: 10 });
    const readBytes = vi.fn(async () => bytes);
    const service = createPushService(store, {
      fileReader: { statFile: async () => ({ size: bytes.length, mtime: 10 }), readBytes },
      blobClient: { uploadBlob: async () => {} },
    });
    const session = createPushSession(async mutation => ({ cursor: 1, entryId: mutation.entryId, revision: 1 }));
    session.maxFileSizeBytes = bytes.length;
    await service.pushPendingMutations(session);
    expect(readBytes).not.toHaveBeenCalled();
    expect(await store.getDirtyEntryMutation("entry-preflight")).toMatchObject({
      status: "blocked", blockedReason: "file_too_large", blockedEncryptedSizeBytes: encryptedSyncBlobSize(bytes.length),
    });
    session.maxFileSizeBytes = encryptedSyncBlobSize(bytes.length);
    expect(await service.unblockFileSizeBlockedMutations(session.maxFileSizeBytes)).toBe(1);
    expect((await service.pushPendingMutations(session)).mutationsPushed).toBe(1);
    expect(readBytes).toHaveBeenCalledOnce();
  });

  it.for(["new mtime", "size only"] as const)("refreshes a same-size edit before blocking (%s)", async (mode, { store }) => {
    await queueNewFile(store, "edited", encodeUtf8("old"));
    const local = await getLocalStateById(store, "entry-edited");
    if (!local) throw new Error("Missing local file");
    await applyLocalState(store, { ...local, localMtime: 10 });
    const bytes = encodeUtf8("new");
    const hash = await hashBytes(bytes);
    const readBytes = vi.fn(async () => bytes.slice());
    const uploadBlob = vi.fn(async () => {});
    const service = createPushService(store, {
      fileReader: {
        readBytes, getFileSize: async () => bytes.length,
        statFile: mode === "new mtime" ? async () => ({ size: bytes.length, mtime: 11 }) : undefined,
      },
      blobClient: { uploadBlob },
    });
    const session = createPushSession(async () => { throw new Error("Unexpected commit"); });
    session.maxFileSizeBytes = bytes.length;
    await service.pushPendingMutations(session);
    const blocked = await store.getDirtyEntryMutation("entry-edited");
    expect(blocked).toMatchObject({ hash, status: "blocked", blockedReason: "file_too_large" });
    expect(await decryptPendingMetadata(blocked)).toEqual({ path: "Folder/edited.md", hash });
    expect(await getLocalStateById(store, "entry-edited")).toMatchObject({ hash, localSize: bytes.length, localMtime: null });
    expect(readBytes).toHaveBeenCalledOnce();
    expect(uploadBlob).not.toHaveBeenCalled();
  });

  it("requeues an unobserved edit before blocking the larger replacement", async ({ store }) => {
    await queueNewFile(store, "grown", encodeUtf8("old"));
    const updated = encodeUtf8("longer replacement");
    const uploadBlob = vi.fn(async () => {});
    const service = createPushService(store, {
      fileReader: { getFileSize: async () => updated.length, readBytes: async () => updated },
      blobClient: { uploadBlob },
    });
    const session = createPushSession(async () => { throw new Error("Unexpected commit"); });
    session.maxFileSizeBytes = encryptedSyncBlobSize(3);
    await service.pushPendingMutations(session);
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(await store.getDirtyEntryMutation("entry-grown")).toMatchObject({
      hash: await hashBytes(updated), status: "blocked", blockedEncryptedSizeBytes: encryptedSyncBlobSize(updated.length),
    });
  });

  it.each([["file_too_large"], [""]])(
    "blocks upserts when blob upload returns a non-quota 413 (%s)",
    async (errorCode) => {
      const store = createTestSyncStore();
      const bytes = encodeUtf8("server rejected body");
      await queueNewFile(store, "upload-413", bytes);

      const session = createPushSession(async () => {
        throw new Error("413-blocked mutation should not be committed");
      });
      session.maxFileSizeBytes = 0;
      const uploadBlob = vi.fn(async () => {
        throw new SyncBlobUploadError(413, errorCode, "payload too large");
      });
      const onBlockedSyncFilesChange = vi.fn();
      const service = createPushService(store, {
        fileReader: readFiles({ "Folder/upload-413.md": bytes }),
        blobClient: { uploadBlob },
        onBlockedSyncFilesChange,
      });

      await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
        mutationsPushed: 0,
        mutationsRequeued: 0,
        hasMore: false,
      });
      expect(uploadBlob).toHaveBeenCalledTimes(1);
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(1);
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(await store.getDirtyEntryMutation("entry-upload-413")).toMatchObject({
        mutationId: "mutation-upload-413",
        status: "blocked",
        blockedReason: "file_too_large",
        blockedEncryptedSizeBytes: expect.any(Number),
        blockedMaxFileSizeBytes: null,
      });
      await store.close();
    },
  );

  it("rechecks the blocked size under the entry lock before clearing it", async ({ store }) => {
    const mutation = {
      entryId: "entry", mutationId: "mutation", op: "upsert" as const, baseRevision: 0,
      blobId: "blob", hash: "hash", encryptedMetadata: "opaque", createdAt: 1,
      status: "blocked" as const, blockedReason: "file_too_large" as const,
      blockedEncryptedSizeBytes: 50, blockedMaxFileSizeBytes: 10,
    };
    await markEntryDirty(store, mutation);
    // Grow the file after the blocked list is read, before Rust checks it under the entry lock.
    const read = store.readEntries.bind(store);
    vi.spyOn(store, "readEntries").mockImplementationOnce(async lookups => {
      const rows = await read(lookups);
      await replaceDirtyEntry(store, { ...mutation, blockedEncryptedSizeBytes: 150 });
      return rows;
    });
    expect(await createPushService(store).unblockFileSizeBlockedMutations(100)).toBe(0);
    expect(await store.getDirtyEntryMutation("entry")).toMatchObject({
      status: "blocked", blockedEncryptedSizeBytes: 150,
    });
  });

  it("unblocks file-size blocked mutations when the server limit increases", async ({ store }) => {
    await markEntryDirty(store, {
      mutationId: "mutation-newly-allowed",
      entryId: "entry-newly-allowed",
      op: "upsert",
      status: "blocked",
      blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: 50,
      blockedMaxFileSizeBytes: 10,
      baseRevision: 0,
      blobId: "blob-newly-allowed",
      hash: "hash-newly-allowed",
      encryptedMetadata: "metadata-newly-allowed",
      createdAt: 1,
    });
    await markEntryDirty(store, {
      mutationId: "mutation-still-too-large",
      entryId: "entry-still-too-large",
      op: "upsert",
      status: "blocked",
      blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: 150,
      blockedMaxFileSizeBytes: 10,
      baseRevision: 0,
      blobId: "blob-still-too-large",
      hash: "hash-still-too-large",
      encryptedMetadata: "metadata-still-too-large",
      createdAt: 2,
    });
    const service = createPushService(store, { fileReader: readFiles({}) });

    await expect(service.unblockFileSizeBlockedMutations(100)).resolves.toBe(1);

    const pending = await store.listDirtyEntries();
    expect(pending).toEqual([expect.objectContaining({ mutationId: "mutation-newly-allowed" })]);
    expect(pending[0]?.status).toBeUndefined();
    expect(pending[0]?.blockedReason).toBeUndefined();
    expect(await store.getDirtyEntryMutation("entry-still-too-large")).toMatchObject({
      mutationId: "mutation-still-too-large",
      status: "blocked",
      blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: 150,
    });
  });

  it("unblocks file-size blocked mutations when file size policy is unlimited", async ({ store }) => {
    await markEntryDirty(store, {
      mutationId: "mutation-unblocked-unlimited",
      entryId: "entry-unblocked-unlimited",
      op: "upsert",
      status: "blocked",
      blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: null,
      blockedMaxFileSizeBytes: 10,
      baseRevision: 0,
      blobId: "blob-unblocked-unlimited",
      hash: "hash-unblocked-unlimited",
      encryptedMetadata: "metadata-unblocked-unlimited",
      createdAt: 1,
    });
    const service = createPushService(store, { fileReader: readFiles({}) });

    await expect(service.unblockFileSizeBlockedMutations(0)).resolves.toBe(1);

    expect(await store.listDirtyEntries()).toEqual([
      expect.objectContaining({ mutationId: "mutation-unblocked-unlimited" }),
    ]);
  });

  it("allows upserts when the server reports an unlimited file size policy", async ({ store }) => {
    const bytes = encodeUtf8("body that is larger than the hosted test limit");
    const hash = await hashBytes(bytes);
    await applyLocalState(store, {
      entryId: "entry-unlimited-size",
      path: "Folder/unlimited-size.md",
      blobId: "blob-unlimited-size",
      hash,
      deleted: false,
      updatedAt: 1,
      localMtime: 1,
      localSize: bytes.byteLength,
    });
    await applyRemoteState(store, {
      entryId: "entry-unlimited-size",
      path: "Folder/unlimited-size.md",
      revision: 0,
      blobId: null,
      hash: null,
      deleted: false,
      updatedAt: 1,
    });
    await queueMutation(store, {
      ...testFile("unlimited-size"),
      mutationId: "mutation-unlimited-size",
      hash,
    });

    const session = createPushSession(async (mutation) => ({
      cursor: 1,
      entryId: mutation.entryId,
      revision: 1,
    }));
    session.maxFileSizeBytes = 0;
    const uploadBlob = vi.fn(async () => {});
    const service = createPushService(store, {
      fileReader: readFiles({ "Folder/unlimited-size.md": bytes }),
      blobClient: { uploadBlob },
    });

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
      cursor: 1,
      mutationsPushed: 1,
      hasMore: false,
    });
    expect(uploadBlob).toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getDirtyEntryMutation("entry-unlimited-size")).toBeNull();
  });

  it("commits a rename without uploading the base blob", async ({ store }) => {
    const bytes = encodeUtf8("body");
    const hash = await hashBytes(bytes);
    await applyRemoteState(store, {
      entryId: "entry-rename",
      path: "Folder/old.md",
      revision: 4,
      blobId: "blob-rename",
      hash,
      deleted: false,
      updatedAt: 1,
    });
    await applyLocalState(store, {
      entryId: "entry-rename",
      path: "Folder/new.md",
      blobId: "blob-rename",
      hash,
      deleted: false,
      updatedAt: 2,
      localMtime: null,
      localSize: bytes.byteLength,
    });
    await queueMutation(store, {
      ...testFile("rename", "Folder/new.md"),
      mutationId: "mutation-rename",
      baseRevision: 4,
      baseBlobId: "blob-rename",
      baseHash: hash,
      hash,
    });

    const committed: CommitMutationPayload[] = [];
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      return { cursor: 1, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const uploadBlob = vi.fn(async () => {});
    const service = createPushService(store, {
      fileReader: readFiles({ "Folder/new.md": bytes }),
      blobClient: { uploadBlob },
    });

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
      cursor: 1,
      mutationsPushed: 1,
      hasMore: false,
    });
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(committed).toHaveLength(1);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getRemoteStateById(store, "entry-rename")).toMatchObject({
      path: "Folder/new.md",
      revision: 5,
      blobId: "blob-rename",
      hash,
    });
  });

  it("stops with pending upserts when the server reports quota exhaustion during upload", async ({
    store,
  }) => {
    const bytes = encodeUtf8("body");
    await queueNewFile(store, "server-quota", bytes);
    await queueNewFile(store, "after-quota", bytes, 2);

    const session = createPushSession(async () => {
      throw new Error("quota-exceeded mutation should not be committed");
    });
    const uploadAttempts: string[] = [];
    const service = createPushService(store, {
      fileReader: readFiles({ "Folder/server-quota.md": bytes, "Folder/after-quota.md": bytes }),
      blobClient: {
        async uploadBlob(_vaultId, blobId) {
          uploadAttempts.push(blobId);
          throw new SyncBlobUploadError(413, "quota_exceeded", "quota exceeded");
        },
      },
    });

    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
      mutationsPushed: 0,
      mutationsRequeued: 0,
      hasMore: true,
      stopReason: "storage_quota_exceeded",
    });
    expect(new Set(uploadAttempts)).toEqual(new Set(["blob-server-quota", "blob-after-quota"]));
    const pending = await store.listDirtyEntries();
    expect(pending.map((mutation) => mutation.mutationId)).toEqual([
      "mutation-server-quota",
      "mutation-after-quota",
    ]);
    expect(pending.map((mutation) => mutation.status ?? "pending")).toEqual(["pending", "pending"]);
    expect(pending.map((mutation) => mutation.blockedReason ?? null)).toEqual([null, null]);
  });

  for (const { title, id, bytes, storageUsedBytes } of [
    {
      title: "stops with a pending upsert when storage quota is exhausted",
      id: "known-quota",
      bytes: encodeUtf8("body"),
      storageUsedBytes: 50_000_000,
    },
    {
      title: "stops with a pending upsert when the server rejects near-quota uploads",
      id: "near-quota",
      bytes: new Uint8Array(600_000).fill(1),
      storageUsedBytes: 49_500_000,
    },
  ]) {
    it(title, async ({ store }) => {
      const { entryId, path } = testFile(id);
      const mutationId = `mutation-${id}`;

      await queueNewFile(store, id, bytes);

      const session = createPushSession(async () => {
        throw new Error("quota-exceeded mutation should not be committed");
      });
      session.storageUsedBytes = storageUsedBytes;
      session.storageLimitBytes = 50_000_000;
      const uploadBlob = vi.fn(async () => {
        throw new SyncBlobUploadError(413, "quota_exceeded", "quota exceeded");
      });
      const service = createPushService(store, {
        fileReader: readFiles({ [path]: bytes }),
        blobClient: { uploadBlob },
      });

      await expect(service.pushPendingMutations(session)).resolves.toMatchObject({
        mutationsPushed: 0,
        mutationsRequeued: 0,
        hasMore: true,
        stopReason: "storage_quota_exceeded",
      });
      expect(uploadBlob).toHaveBeenCalledTimes(1);
      const pending = await store.listDirtyEntries();
      expect(pending.map((mutation) => mutation.mutationId)).toEqual([mutationId]);
      const quotaMutation = await store.getDirtyEntryMutation(entryId);
      expect(quotaMutation).toMatchObject({ mutationId });
      expect(quotaMutation?.status ?? "pending").toBe("pending");
      expect(quotaMutation?.blockedReason ?? null).toBeNull();
    });
  }
});

it("blocks incompatible paths before reading content", async ({ store }) => {
  await queueMutation(store, {
    entryId: "entry", mutationId: "mutation", path: "Notes/a:b.md", blobId: "blob", hash: "hash",
  });
  const service = createPushService(store);
  await service.pushPendingMutations(createPushSession(async () => { throw new Error("Unexpected commit"); }));
  expect(await store.getDirtyEntryMutation("entry")).toMatchObject({ status: "blocked", blockedReason: "incompatible_path" });
});
