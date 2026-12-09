import { describe, expect, vi } from "vitest";
import { createSyncRuntime } from "../host";
import { testPlatform } from "../../test-support/platform";
import { SyncRealtimeClient } from "../../remote/realtime/client";
import { it } from "../../test-support/memory/store-test";
import { decryptPendingMetadata, queueMutation, queueNewFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { encryptedSyncBlobSize } from "../../test-support/crypto";
import { SyncBlobUploadError } from "../../remote/transfer/blob-client";
import { createPushService, createPushSession, readFiles } from "./helpers";
import { applyLocalState, getLocalStateById } from "../../test-support/entries";

describe("Push drain: limits", () => {
  it("blocks a known oversized file before reading and retries it after a plan change", async ({ store }) => {
    const bytes = encodeUtf8("payload");
    await queueNewFile(store, "preflight", bytes);
    const local = await getLocalStateById(store, "entry-preflight");
    if (!local) throw new Error("Missing local file");
    await applyLocalState(store, { ...local, localMtime: 10 });
    const readBytes = vi.fn(async () => bytes);
    const onBlockedSyncFilesChange = vi.fn();
    const service = createPushService(store, {
      onBlockedSyncFilesChange,
      fileReader: { statFile: async () => ({ size: bytes.length, mtime: 10 }), readBytes },
      blobClient: { uploadBlob: async () => {} },
    });
    const session = createPushSession(async mutation => ({ cursor: 1, entryId: mutation.entryId, revision: 1 }));
    session.maxFileSizeBytes = bytes.length;
    await service.pushNow(session);
    expect(readBytes).not.toHaveBeenCalled();
    expect(onBlockedSyncFilesChange).toHaveBeenCalledOnce();
    expect(await store.getDirtyEntryMutation("entry-preflight")).toMatchObject({
      mutationId: "mutation-preflight", status: "blocked", blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: encryptedSyncBlobSize(bytes.length), blockedMaxFileSizeBytes: bytes.length,
    });
    session.maxFileSizeBytes = encryptedSyncBlobSize(bytes.length);
    const runtime = createSyncRuntime(testPlatform({ shouldDeferSyncWork: () => true }));
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    try {
      runtime.setStore(store);
      await runtime.startAutoSync();
      expect(await store.listDirtyEntries()).toHaveLength(1);
    } finally {
      open.mockRestore();
      await runtime.dispose();
    }
    await service.pushNow(session);
    expect(await store.listDirtyEntries()).toEqual([]);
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
    await service.pushNow(session);
    const blocked = await store.getDirtyEntryMutation("entry-edited");
    expect(blocked).toMatchObject({ hash, status: "blocked", blockedReason: "file_too_large" });
    expect(await decryptPendingMetadata(blocked)).toEqual({ path: "Folder/edited.md", hash });
    expect(await getLocalStateById(store, "entry-edited")).toMatchObject({ hash, localSize: bytes.length, localMtime: null });
    expect(readBytes).toHaveBeenCalledOnce();
    expect(uploadBlob).not.toHaveBeenCalled();
  });

  it.for(["file_too_large", ""])("maps a non-quota HTTP 413 to a blocked file (%s)", async (code, { store }) => {
    const bytes = encodeUtf8("server rejected body");
    await queueNewFile(store, "upload", bytes);
    const session = createPushSession(async () => { throw new Error("Unexpected commit"); });
    session.maxFileSizeBytes = 0;
    const uploadBlob = vi.fn(async () => { throw new SyncBlobUploadError(413, code, "payload too large"); });
    const onBlockedSyncFilesChange = vi.fn();
    await createPushService(store, {
      fileReader: readFiles({ "Folder/upload.md": bytes }), blobClient: { uploadBlob }, onBlockedSyncFilesChange,
    }).pushNow(session);
    expect(uploadBlob).toHaveBeenCalledOnce();
    expect(onBlockedSyncFilesChange).toHaveBeenCalledOnce();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getDirtyEntryMutation("entry-upload")).toMatchObject({
      status: "blocked", blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: encryptedSyncBlobSize(bytes.length), blockedMaxFileSizeBytes: null,
    });
  });
});

it("blocks incompatible paths before reading content", async ({ store }) => {
  await queueMutation(store, {
    entryId: "entry", mutationId: "mutation", path: "Notes/a:b.md", blobId: "blob", hash: "hash",
  });
  const service = createPushService(store);
  await service.pushNow(createPushSession(async () => { throw new Error("Unexpected commit"); }));
  expect(await store.getDirtyEntryMutation("entry")).toMatchObject({ status: "blocked", blockedReason: "incompatible_path" });
});
