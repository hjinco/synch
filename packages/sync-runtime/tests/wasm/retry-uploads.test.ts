import { describe, expect, vi } from "bun:test";
import { it } from "../support/memory/store-test";
import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { decryptSyncBlob } from "../support/crypto";
import { queueMutation } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { SyncRealtimeError } from "../../src/transport/realtime/contracts";
import type { SyncStore } from "@synch/sync-runtime/store";
import {
  createPushService,
  createPushSession,
  pushAcrossReconnects,
  readFiles,
  TEST_VAULT_KEY,
} from "../support/scenarios/operations";

describe("Push retry uploads", () => {
  it("passes retained ciphertext through Wasm across reconnects", async ({ store }) => {
    const { bytes, blobId } = await arrangePendingUpsert(store);
    const runtime = createTestContentRuntime({ maxBytesInFlight: 4096 });
    const uploadBlob = vi.fn(async (_vault: string, _id: string, _bytes: Uint8Array) => {});
    const service = createPushService(store, {
      contentRuntime: runtime,
      fileReader: { readBytes: async () => bytes },
      blobClient: { uploadBlob },
    });
    const offline = new Error("offline");
    const commit = vi.fn(accept).mockRejectedValueOnce(offline);
    const attempt = await pushAcrossReconnects(service, createPushSession(commit));
    await expect(attempt()).rejects.toBe(offline);
    commit.mockRejectedValueOnce(new SyncRealtimeError("blob_not_staged", "missing blob"));
    await expect(attempt()).rejects.toMatchObject({ code: "blob_not_staged" });
    expect(uploadBlob).toHaveBeenCalledOnce();
    await attempt();
    expect(uploadBlob).toHaveBeenCalledTimes(2);
    const base = await store.getBlob(blobId);
    if (!base) throw new Error("Missing merge base");
    expect(base.encryptedBytes).toEqual(uploadBlob.mock.calls[1]![2]);
    await expect(decryptSyncBlob(TEST_VAULT_KEY, base.encryptedBytes, { blobId })).resolves.toEqual(
      bytes,
    );
  });

  it("surfaces the store error if a commit cannot be saved through Wasm", async ({ store }) => {
    const { bytes } = await arrangePendingUpsert(store);
    const service = createPushService(store, {
      fileReader: readFiles({ "Folder/note.md": bytes }),
      blobClient: { async uploadBlob() {} },
    });
    const attempt = await pushAcrossReconnects(service, createPushSession(accept));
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
});

async function accept({ entryId, baseRevision }: { entryId: string; baseRevision: number }) {
  return { cursor: baseRevision + 1, entryId, revision: baseRevision + 1 };
}

async function arrangePendingUpsert(store: SyncStore) {
  const bytes = encodeUtf8("note body");
  const hash = await hashBytes(bytes);
  const blobId = "blob-note";
  await queueMutation(store, {
    entryId: "entry-note",
    mutationId: "mutation-note",
    path: "Folder/note.md",
    blobId,
    hash,
  });
  return { bytes, hash, blobId };
}
