import { SyncBlobUploadError } from "../../src/transport/transfer/blob-client";
import { describe, expect, vi } from "bun:test";
import { it } from "../support/memory/store-test";
import { queueMutation, queueNewFile } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import { createPushService, createPushSession, readFiles } from "../support/scenarios/operations";

describe("Push drain: basic queue", () => {
  it("uploads and commits a file above the former 3 MB cap", async ({ store }) => {
    const bytes = new Uint8Array(3_000_001);
    await queueNewFile(store, "large", bytes);
    const session = createPushSession(async (mutation) => ({
      cursor: 1,
      entryId: mutation.entryId,
      revision: mutation.baseRevision + 1,
    }));
    const uploadBlob = vi.fn(async () => {});
    const onBlockedSyncFilesChange = vi.fn();
    await createPushService(store, {
      fileReader: readFiles({ "Folder/large.md": bytes }),
      blobClient: { uploadBlob },
      onBlockedSyncFilesChange,
    }).pushNow(session);
    expect(uploadBlob).toHaveBeenCalledOnce();
    expect(onBlockedSyncFilesChange).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getEntryById("entry-large")).toMatchObject({ revision: 1 });
  });

  it("keeps the edit pending when the host returns HTTP 413 without a code", async ({ store }) => {
    const bytes = encodeUtf8("server rejected body");
    await queueNewFile(store, "upload", bytes);
    const session = createPushSession(async () => {
      throw new Error("Unexpected commit");
    });
    const failure = new SyncBlobUploadError(413, "", "payload too large");
    const uploadBlob = vi.fn(async () => {
      throw failure;
    });
    const onBlockedSyncFilesChange = vi.fn();
    const service = createPushService(store, {
      fileReader: readFiles({ "Folder/upload.md": bytes }),
      blobClient: { uploadBlob },
      onBlockedSyncFilesChange,
    });
    await expect(service.pushNow(session)).rejects.toBe(failure);
    expect(uploadBlob).toHaveBeenCalledOnce();
    expect(onBlockedSyncFilesChange).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "entry-upload" }]);
  });

  it("preserves the original JS error when the blocked files callback also throws", async ({
    store,
  }) => {
    const bytes = encodeUtf8("body");
    await queueMutation(store, {
      entryId: "blocked",
      mutationId: "m-blocked",
      blobId: "blocked-blob",
      path: "a:b.md",
      hash: await hashBytes(bytes),
    });
    await queueNewFile(store, "upload", bytes);
    const failure = new Error("commit failed");
    const changed = vi.fn(() => {
      throw new Error("notification failed");
    });
    const service = createPushService(store, {
      fileReader: readFiles({ "a:b.md": bytes, "Folder/upload.md": bytes }),
      blobClient: { async uploadBlob() {} },
      onBlockedSyncFilesChange: changed,
    });
    await expect(
      service.pushNow(
        createPushSession(async () => {
          throw failure;
        }),
      ),
    ).rejects.toBe(failure);
    expect(changed).toHaveBeenCalledOnce();
    expect(await store.getDirtyEntryMutation("blocked")).toMatchObject({
      status: "blocked",
      blockedReason: "incompatible_path",
    });
  });

  it("reports failed verification and the successful retry in JS diagnostics", async ({
    store,
  }) => {
    await queueNewFile(store, "note", encodeUtf8("stale body"));
    const diagnostics = new InMemorySyncDiagnostics("test");
    const service = createPushService(store, {
      diagnostics,
      fileReader: readFiles({ "Folder/note.md": encodeUtf8("current body") }),
      blobClient: { async uploadBlob() {} },
    });
    await service.pushNow(
      createPushSession(async (mutation) => ({
        cursor: 1,
        entryId: mutation.entryId,
        revision: 1,
      })),
    );
    const verification = diagnostics
      .getSnapshot()
      .text.split("\n")
      .filter((line) => line.includes('stage="verify"'));
    expect(verification.map((line) => line.match(/status="(\w+)"/)?.[1])).toEqual([
      "started",
      "failed",
      "started",
      "completed",
    ]);
  });

  it("starts every commit log before returning the first recording error", async ({ store }) => {
    const files: Record<string, Uint8Array> = {};
    for (const id of ["a", "b"]) {
      const path = `${id}.md`;
      const bytes = encodeUtf8(id);
      files[path] = bytes;
      await queueMutation(store, {
        mutationId: `mutation-${id}`,
        entryId: id,
        blobId: `blob-${id}`,
        path,
        hash: await hashBytes(bytes),
      });
    }
    const diagnostics = new InMemorySyncDiagnostics("test");
    const errors: Error[] = [];
    vi.spyOn(diagnostics, "record").mockImplementation((event) => {
      if (
        event.type === "file_transfer_stage" &&
        event.stage === "commit" &&
        event.status === "started"
      ) {
        const error = new Error(event.path);
        errors.push(error);
        throw error;
      }
    });
    const commit = vi.fn(async () => {
      throw new Error("unexpected commit");
    });
    const service = createPushService(store, {
      diagnostics,
      fileReader: readFiles(files),
      blobClient: { async uploadBlob() {} },
    });
    const failure = await service.pushNow(createPushSession(commit)).catch((error) => error);
    expect(errors).toHaveLength(2);
    expect(failure).toBe(errors[0]);
    expect(commit).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toHaveLength(2);
  });

  it("forwards JS diagnostics and callbacks when HTTP 409 means the blob already exists", async ({
    store,
  }) => {
    const bytes = encodeUtf8("new body");
    await queueNewFile(store, "new", bytes);
    await queueMutation(store, {
      mutationId: "mutation-delete",
      entryId: "entry-deleted",
      op: "delete",
      baseRevision: 2,
      blobId: null,
      hash: null,
      path: "Folder/deleted.md",
      createdAt: 2,
    });
    const diagnostics = new InMemorySyncDiagnostics("test");
    const record = vi.spyOn(diagnostics, "record");
    const onFileSyncStarted = vi.fn();
    const onFileSyncCompleted = vi.fn();
    const setSyncProgress = vi.fn();
    const uploadBlob = vi.fn(async () => {
      throw new SyncBlobUploadError(409, "exists", "already stored");
    });
    let cursor = 10;
    const session = createPushSession(async (mutation) => ({
      cursor: ++cursor,
      entryId: mutation.entryId,
      revision: mutation.baseRevision + 1,
    }));
    const poll = vi.spyOn(session, "listEntryStates");
    await createPushService(store, {
      diagnostics,
      fileReader: { readBytes: async () => bytes },
      blobClient: { uploadBlob },
      onFileSyncStarted,
      onFileSyncCompleted,
      setSyncProgress,
    }).pushNow(session);

    expect(uploadBlob).toHaveBeenCalledOnce();
    expect(poll).toHaveBeenCalledOnce();
    expect(await store.getCursor()).toBe(0);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(onFileSyncStarted).toHaveBeenCalledTimes(2);
    expect(onFileSyncStarted).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "upsert", path: "Folder/new.md" }),
    );
    expect(onFileSyncStarted).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "delete", path: "Folder/deleted.md" }),
    );
    expect(onFileSyncCompleted).toHaveBeenCalledTimes(2);
    expect(onFileSyncCompleted).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operation: "upsert",
        path: "Folder/new.md",
        revision: 1,
      }),
    );
    expect(onFileSyncCompleted).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operation: "delete",
        path: "Folder/deleted.md",
        revision: 3,
      }),
    );
    expect(setSyncProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "push",
        totalKnown: true,
        completedEntries: 2,
        totalEntries: 2,
      }),
    );
    const stages = record.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "file_transfer_stage");
    expect(stages).toContainEqual(
      expect.objectContaining({
        stage: "read",
        status: "started",
        sizeBytes: bytes.length,
        operationId: expect.any(Number),
      }),
    );
    expect(stages.filter((event) => event.stage === "upload").map((event) => event.status)).toEqual(
      ["started", "completed"],
    );
    expect(new Set(stages.map((event) => event.operationId)).size).toBe(1);
    expect(await store.getEntryById("entry-deleted")).toMatchObject({
      deleted: true,
      blobId: null,
      hash: null,
      localMtime: null,
      localSize: null,
    });
  });
});
