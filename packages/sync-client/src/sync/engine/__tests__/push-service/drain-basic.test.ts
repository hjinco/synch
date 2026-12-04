import { describe, expect } from "vitest";
import { it } from "../../../../test-support/memory/store-test";
import { queueMutation } from "../../../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../../content/content";
import { decryptSyncBlob, decryptSyncMetadata } from "../../../crypto/crypto";
import { InMemorySyncDiagnostics } from "../../../diagnostics/in-memory";
import type { CommitMutationPayload } from "../../../remote/realtime-client";
import {
  createPushService,
  createPushSession,
  metadataContextFromPayload,
  pushResult,
  TEST_VAULT_KEY,
} from "./helpers";

describe("SyncPushService drain: basic queue", () => {
  it("flushes queued mutations and updates the local store", async ({ store }) => {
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
      fileReader: {
        async readBytes(path) {
          if (path === "Folder/new.md") {
            return new TextEncoder().encode("new body");
          }

          throw new Error(`unexpected read for ${path}`);
        },
      },
      blobClient: {
        async uploadBlob(_vaultId, blobId, bytes, transfer) {
          await transfer?.run("upload", async () => { uploaded.push({ blobId, bytes }); });
        },
      },
      onProgress: async (progress) => {
        progressUpdates.push(progress);
      },
      onFileSyncStarted: ({ operation, path }) => {
        fileSyncEvents.push(`started:${operation}:${path}`);
      },
      onFileSyncCompleted: ({ operation, path, revision }) => {
        fileSyncEvents.push(`completed:${operation}:${path}:${revision}`);
      },
    });

    const result = await service.pushPendingMutations(session);
    const steps = diagnostics.getSnapshot().text.split("\n")
      .filter((line) => line.includes("file_transfer_stage"));
    const ids = new Set(steps.map((line) => line.match(/operationId=(\d+)/)?.[1]));
    expect(ids.size).toBe(1);
    for (const id of ids) {
      const operation = steps.filter((line) => line.includes(`operationId=${id} `));
      expect(operation.join("\n")).toContain("sizeBytes=");
      expect(operation.map((line) => line.match(/stage="(\w+)" status="(\w+)"/)?.slice(1))).toEqual(
        ["read", "verify", "encrypt", "upload", "commit"].flatMap((stage) => [[stage, "started"], [stage, "completed"]]),
      );
    }

    expect(result).toEqual(
      pushResult({
        cursor: 12,
        mutationsPushed: 2,
        filesCreatedOrUpdated: 1,
        filesDeleted: 1,
        shouldPullAfterPush: true,
      }),
    );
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

  it("checkpoints accepted push cursors when they are contiguous with the last pull", async ({ store }) => {
    await store.setCursor(10);
    await queueMutation(store, {
      mutationId: "mutation-delete-a",
      entryId: "entry-a",
      op: "delete",
      baseRevision: 1,
      blobId: null,
      hash: null,
      path: "Folder/a.md",
    });
    await queueMutation(store, {
      mutationId: "mutation-delete-b",
      entryId: "entry-b",
      op: "delete",
      baseRevision: 2,
      blobId: null,
      hash: null,
      createdAt: 2,
      path: "Folder/b.md",
    });

    const cursors = [11, 12];
    const session = createPushSession(async (mutation) => ({
      cursor: cursors.shift() ?? 0,
      entryId: mutation.entryId,
      revision: mutation.baseRevision + 1,
    }));
    const service = createPushService(store);

    await expect(service.pushPendingMutations(session)).resolves.toEqual(
      pushResult({ cursor: 12, mutationsPushed: 2, filesDeleted: 2 }),
    );
    expect(await store.getCursor()).toBe(12);
  });

  it("keeps accepted push cursors out of the checkpoint when they leave a gap", async ({ store }) => {
    await store.setCursor(10);
    await queueMutation(store, {
      mutationId: "mutation-delete-gap",
      entryId: "entry-gap",
      op: "delete",
      baseRevision: 1,
      blobId: null,
      hash: null,
      path: "Folder/gap.md",
    });

    const session = createPushSession(async (mutation) => ({
      cursor: 12,
      entryId: mutation.entryId,
      revision: mutation.baseRevision + 1,
    }));
    const service = createPushService(store);

    await expect(service.pushPendingMutations(session)).resolves.toEqual(
      pushResult({ cursor: 12, mutationsPushed: 1, filesDeleted: 1, shouldPullAfterPush: true }),
    );
    expect(await store.getCursor()).toBe(10);
  });

  it("returns without using the realtime session when the queue is empty", async ({ store }) => {
    let committed = false;
    const session = createPushSession(async () => {
      committed = true;
      throw new Error("should not commit");
    });
    const service = createPushService(store);

    await expect(service.pushPendingMutations(session)).resolves.toEqual(pushResult());
    expect(committed).toBe(false);
  });
});
