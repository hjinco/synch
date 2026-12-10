import { SyncBlobUploadError } from "../../src/transport/transfer/blob-client";
import { describe, expect, vi } from "vitest";
import { it } from "../support/memory/store-test";
import { queueMutation, queueNewFile, syncedEntry } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { decryptSyncBlob, decryptSyncMetadata, encryptedSyncBlobSize } from "../support/crypto";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import type { CommitMutationPayload } from "../support/remote/session-contracts";
import {
  createPushService,
  createPushSession,
  metadataContextFromPayload,
  readFiles,
  TEST_VAULT_KEY,
} from "../support/scenarios/operations";

describe("Push drain: basic queue", () => {
  it("records a blocked file when the host returns HTTP 413 without a code", async ({ store }) => {
    const bytes = encodeUtf8("server rejected body");
    await queueNewFile(store, "upload", bytes);
    const session = createPushSession(async () => { throw new Error("Unexpected commit"); });
    session.maxFileSizeBytes = 0;
    const uploadBlob = vi.fn(async () => { throw new SyncBlobUploadError(413, "", "payload too large"); });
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

  it("preserves the original JS error when the blocked files callback also throws", async ({ store }) => {
    const bytes = encodeUtf8("body");
    await queueMutation(store, {
      entryId: "blocked", mutationId: "m-blocked", blobId: "blocked-blob",
      path: "a:b.md", hash: await hashBytes(bytes),
    });
    await queueNewFile(store, "upload", bytes);
    const failure = new Error("commit failed");
    const changed = vi.fn(() => { throw new Error("notification failed"); });
    const service = createPushService(store, {
      fileReader: readFiles({ "a:b.md": bytes, "Folder/upload.md": bytes }),
      blobClient: { async uploadBlob() {} },
      onBlockedSyncFilesChange: changed,
    });
    await expect(service.pushNow(createPushSession(async () => { throw failure; }))).rejects.toBe(failure);
    expect(changed).toHaveBeenCalledOnce();
    expect(await store.getDirtyEntryMutation("blocked")).toMatchObject({
      status: "blocked", blockedReason: "incompatible_path",
    });
  });

  it("reports failed verification and the successful retry in JS diagnostics", async ({ store }) => {
    await queueNewFile(store, "note", encodeUtf8("stale body"));
    const diagnostics = new InMemorySyncDiagnostics("test");
    const service = createPushService(store, {
      diagnostics,
      fileReader: readFiles({ "Folder/note.md": encodeUtf8("current body") }),
      blobClient: { async uploadBlob() {} },
    });
    await service.pushNow(createPushSession(async mutation => ({
      cursor: 1, entryId: mutation.entryId, revision: 1,
    })));
    const verification = diagnostics.getSnapshot().text.split("\n")
      .filter(line => line.includes('stage="verify"'));
    expect(verification.map(line => line.match(/status="(\w+)"/)?.[1])).toEqual([
      "started", "failed", "started", "completed",
    ]);
  });

  it("starts every commit log before returning the first recording error", async ({ store }) => {
    const files: Record<string, Uint8Array> = {};
    for (const id of ["a", "b"]) {
      const path = `${id}.md`;
      const bytes = encodeUtf8(id);
      files[path] = bytes;
      await queueMutation(store, {
        mutationId: `mutation-${id}`, entryId: id, blobId: `blob-${id}`, path, hash: await hashBytes(bytes),
      });
    }
    const diagnostics = new InMemorySyncDiagnostics("test");
    const errors: Error[] = [];
    vi.spyOn(diagnostics, "record").mockImplementation(event => {
      if (event.type === "file_transfer_stage" && event.stage === "commit" && event.status === "started") {
        const error = new Error(event.path);
        errors.push(error);
        throw error;
      }
    });
    const commit = vi.fn(async () => { throw new Error("unexpected commit"); });
    const service = createPushService(store, {
      diagnostics, fileReader: readFiles(files), blobClient: { async uploadBlob() {} },
    });
    const failure = await service.pushNow(createPushSession(commit)).catch(error => error);
    expect(errors).toHaveLength(2);
    expect(failure).toBe(errors[0]);
    expect(commit).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toHaveLength(2);
  });

  it("sizes an upload from the stored entry when the vault cannot stat files", async ({ store }) => {
    const body = encodeUtf8("stored size");
    const hash = await hashBytes(body);
    await store.upsertEntry(syncedEntry({
      entryId: "entry-sized", path: "sized.md", blobId: null, revision: 0, hash, localMtime: 1, localSize: body.byteLength,
    }));
    await queueMutation(store, { mutationId: "m", entryId: "entry-sized", blobId: "blob-sized", hash, path: "sized.md" });
    const diagnostics = new InMemorySyncDiagnostics("test");
    const session = createPushSession(async (mutation) => ({ cursor: 1, entryId: mutation.entryId, revision: 1 }));
    await createPushService(store, {
      diagnostics,
      fileReader: { readBytes: async () => body },
      blobClient: { async uploadBlob() {} },
    }).pushNow(session);
    const read = diagnostics.getSnapshot().text.split("\n")
      .find((line) => line.includes('stage="read" status="started"'));
    expect(read).toContain(`sizeBytes=${body.byteLength}`);
  });

  it.for([false, true])("commits an upload and records its stages (duplicate: %s)", async (duplicate, { store }) => {
    const upsertHash = await hashBytes(encodeUtf8("new body"));
    const upsertBlobId = "blob-upsert-uuid";
    await queueMutation(store, {
      mutationId: "mutation-upsert",
      entryId: "entry-upsert",
      blobId: upsertBlobId,
      hash: upsertHash,
      path: "Folder/new.md",
    });
    await queueMutation(store, {
      mutationId: "mutation-delete",
      entryId: "entry-deleted",
      op: "delete",
      baseRevision: 2,
      blobId: null,
      hash: null,
      createdAt: 2,
      path: "Folder/deleted.md",
    });

    const committed: Array<CommitMutationPayload> = [];
    const uploaded: Array<{ blobId: string; bytes: Uint8Array }> = [];
    const fileSyncEvents: string[] = [];
    const progressUpdates: Array<{ completedEntries: number; totalEntries: number }> = [];
    let nextCursor = 10;
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const diagnostics = new InMemorySyncDiagnostics("test");
    const service = createPushService(store, {
      diagnostics,
      fileReader: readFiles({ "Folder/new.md": encodeUtf8("new body") }),
      blobClient: {
        async uploadBlob(_vaultId, blobId, bytes) {
          uploaded.push({ blobId, bytes });
          if (duplicate) throw new SyncBlobUploadError(409, "exists", "already stored");
        },
      },
      setSyncProgress: progress => {
        if (progress?.direction === "push") progressUpdates.push(progress);
      },
      onFileSyncStarted: ({ operation, path }) => {
        fileSyncEvents.push(`started:${operation}:${path}`);
      },
      onFileSyncCompleted: ({ operation, path, revision }) => {
        fileSyncEvents.push(`completed:${operation}:${path}:${revision}`);
      },
    });

    const poll = vi.spyOn(session, "listEntryStates");
    await service.pushNow(session);
    const steps = diagnostics.getSnapshot().text.split("\n")
      .filter((line) => line.includes("file_transfer_stage"));
    const ids = new Set(steps.map((line) => line.match(/operationId=(\d+)/)?.[1]));
    expect(ids.size).toBe(1);
    expect(steps.join("\n")).toContain("sizeBytes=");
    expect(steps.map(line => line.match(/stage="(\w+)" status="(\w+)"/)?.slice(1))).toEqual(
      ["read", "verify", "encrypt", "upload", "commit"].flatMap(stage => [[stage, "started"], [stage, "completed"]]),
    );

    expect(poll).toHaveBeenCalledOnce();
    expect(progressUpdates[0]).toEqual({
      direction: "push", totalKnown: false, completedEntries: 0, totalEntries: 0,
    });
    expect(progressUpdates[progressUpdates.length - 1]).toEqual({
      direction: "push",
      totalKnown: true,
      completedEntries: 2,
      totalEntries: 2,
    });
    expect(committed.map(({ entryId, op, baseRevision }) => ({ entryId, op, baseRevision }))).toEqual([
      { entryId: "entry-upsert", op: "upsert", baseRevision: 0 },
      { entryId: "entry-deleted", op: "delete", baseRevision: 2 },
    ]);
    expect(uploaded).toHaveLength(1);
    expect(fileSyncEvents.slice(0, 2)).toEqual(
      expect.arrayContaining(["started:upsert:Folder/new.md", "started:delete:Folder/deleted.md"]),
    );
    expect(fileSyncEvents.slice(2)).toEqual([
      "completed:upsert:Folder/new.md:1",
      "completed:delete:Folder/deleted.md:3",
    ]);
    expect(new TextDecoder().decode(uploaded[0]?.bytes ?? new Uint8Array())).not.toBe("new body");
    expect(new TextDecoder().decode(uploaded[0]?.bytes.slice(0, 4))).toBe("SYNB");
    await expect(
      decryptSyncBlob(TEST_VAULT_KEY, uploaded[0]?.bytes ?? new Uint8Array(), {
        blobId: uploaded[0]?.blobId ?? "",
      }),
    ).resolves.toEqual(new TextEncoder().encode("new body"));
    await expect(
      decryptSyncMetadata(
        TEST_VAULT_KEY,
        committed[0]?.encryptedMetadata ?? "",
        metadataContextFromPayload(committed[0]),
      ),
    ).resolves.toEqual({ path: "Folder/new.md", hash: upsertHash });
    expect(uploaded[0]?.blobId).toBe(upsertBlobId);
    expect(await store.getCursor()).toBe(0);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getEntryByPath("Folder/new.md")).toEqual({
      entryId: "entry-upsert",
      path: "Folder/new.md",
      revision: 1,
      blobId: upsertBlobId,
      hash: upsertHash,
      deleted: false,
      updatedAt: expect.any(Number),
      localMtime: null,
      localSize: null,
    });
    expect(await store.getEntryById("entry-deleted")).toEqual({
      entryId: "entry-deleted",
      path: "Folder/deleted.md",
      revision: 3,
      blobId: null,
      hash: null,
      deleted: true,
      updatedAt: expect.any(Number),
      localMtime: null,
      localSize: null,
    });
  });
});
