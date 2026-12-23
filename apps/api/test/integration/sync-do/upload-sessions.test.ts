import { envelope } from "../../helpers/metadata-envelope";
import { createMetadataBudget } from "../../../src/server/engine/application/vault/metadata-budget";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { DurableObjectCoordinatorStorageHandle } from "../../../src/deploy/runtimes/cloudflare/storage-handle";
import { entryVersions, mutationReceipts, objectMembers } from "../../../src/server/db/do";
import { V3_UPLOAD_IDLE_MS } from "../../../src/server/engine/domain/blobs/v3-objects";
import { R2BlobObjectStorage } from "../../../src/deploy/runtimes/cloudflare/r2-object-storage";
import {
  confirmUpload,
  objectRequest,
  restoredSessions,
  uploadPlan,
} from "../../helpers/upload-sessions";
import { commitMutation, sealUpload } from "../../helpers/v3-commit";
import { testId } from "../../helpers/uuid";
import { block, page } from "../../helpers/v3-objects";

function withVault(
  test: (handle: DurableObjectCoordinatorStorageHandle, vaultId: string) => Promise<void>,
) {
  const vaultId = crypto.randomUUID();
  return runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_instance, state) => {
    const handle = new DurableObjectCoordinatorStorageHandle(state.storage);
    restoredSessions(handle, () => 100).stores.state.ensureVaultState(vaultId, {
      storageLimitBytes: 100_000,
      versionHistoryRetentionDays: 1,
    });
    await test(handle, vaultId);
  });
}

const device = {
  sid: "session",
  userId: "user",
  localVaultId: testId("device"),
  authExpiresAt: Number.MAX_SAFE_INTEGER,
};

it("resumes an upload, replays a full declaration batch and seals a shared block on Durable SQLite", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const plan = uploadPlan("pages", "page", 2);
    const { transferId } = plan;
    const [p, q] = [testId("a"), testId("b")].sort();
    const { uploads: first } = restoredSessions(handle, () => 100);
    await first.begin(actor, plan);
    await first.declare(actor, {
      transferId,
      parentId: plan.root.blobId,
      batch: 0,
      children: [page(p, 257), page(q)],
    });
    const ids = Array.from({ length: 257 }, (_, i) => testId("block-" + i)).sort();
    const batch = {
      transferId,
      parentId: p,
      batch: 0,
      children: ids.slice(0, 256).map((id) => block(id)),
    };
    expect((await first.declare(actor, batch)).missingIds).toHaveLength(256);

    const { uploads, stores, commitV3, downloads } = restoredSessions(handle, () => 200);
    expect(await uploads.begin(actor, plan)).toMatchObject({
      phase: "open",
      expiresAt: 100 + V3_UPLOAD_IDLE_MS,
      missingCount: 259,
    });
    expect(await uploads.declare(actor, batch)).toMatchObject({ replay: true, nextBatch: 1 });
    await uploads.declare(actor, { ...batch, batch: 1, children: [block(ids[256])] });
    const status = await uploads.status(actor, { transferId, parentId: p });
    const tail = await uploads.status(actor, { transferId, parentId: p, after: status.after! });
    expect(tail.children).toMatchObject([{ blobId: ids[256], state: "missing" }]);
    await uploads.declare(actor, {
      transferId,
      parentId: q,
      batch: 0,
      children: [block(ids[0], "reuse")],
    });
    expect(stores.state.readStorageUsedBytes()).toBe(260 * 64);
    for (const id of ids) await confirmUpload(uploads, actor, plan, block(id), p);
    expect((await uploads.declare(actor, batch)).missingIds).toEqual([]);
    for (const id of [p, q]) await confirmUpload(uploads, actor, plan, page(id));
    await confirmUpload(uploads, actor, plan);
    expect(await uploads.seal(actor, transferId)).toMatchObject({
      phase: "sealed",
      missingCount: 0,
    });
    expect(stores.state.readStorageUsedBytes()).toBe(260 * 64);
    await commitV3(actor, { mutations: [commitMutation(plan)] });
    const lease = { rootId: plan.root.blobId, readId: testId("manifest-read") };
    await downloads.acquire(actor, { ...lease, entryId: plan.entryId, revision: 1 });
    const firstPage = await downloads.members(actor, { ...lease, parentId: p });
    expect(firstPage.children).toHaveLength(256);
    const after = firstPage.after!;
    expect(after).toEqual({ rootId: lease.rootId, parentId: p, batch: 0 });
    const lastPage = await downloads.members(actor, { ...lease, parentId: p, after });
    expect(lastPage).toEqual({
      parentId: p,
      children: [{ blobId: ids[256], kind: "block", sizeBytes: 64 }],
      after: null,
    });
    for (const cursor of [
      { ...after, parentId: q },
      { ...after, rootId: q },
      { ...after, batch: 1 },
    ]) {
      await expect(
        downloads.members(actor, { ...lease, parentId: p, after: cursor }),
      ).rejects.toThrow("invalid_cursor");
    }
    expect(await downloads.release(actor, lease)).toBe(true);
  }));

it("rolls back a late conflict and enforces device ownership and expiry on Durable SQLite", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    let now = 100;
    const { uploads, stores } = restoredSessions(handle, () => now);
    const plan = uploadPlan("inline", "block", 2);
    const { transferId } = plan;
    await uploads.begin(actor, plan);
    const [a, b] = [testId("a"), testId("b")].sort();
    const batch = {
      transferId,
      parentId: plan.root.blobId,
      batch: 0,
      children: [block(a), block(b, "reuse")],
    };
    await expect(uploads.declare(actor, batch)).rejects.toThrow("object_reuse_mismatch");
    expect(stores.objects.read(a)).toBeNull();
    expect(stores.state.readStorageUsedBytes()).toBe(64);
    expect(handle.db.select().from(objectMembers).all()).toEqual([]);
    await expect(
      uploads.cancel({ ...actor, localVaultId: testId("another") }, transferId),
    ).rejects.toThrow("upload_forbidden");
    await uploads.declare(actor, { ...batch, children: [block(a), block(b)] });
    now += V3_UPLOAD_IDLE_MS;
    await expect(uploads.status(actor, { transferId })).rejects.toThrow("upload_expired");
    const replacement = { ...uploadPlan("fresh"), mutationId: plan.mutationId };
    await uploads.begin(actor, replacement);
    expect(stores.uploads.read(transferId)?.phase).toBe("closed");
    expect(stores.objects.read(plan.root.blobId)?.deleteAfter).toBe(now);
  }));

it("stores ciphertext through R2, then recovers the exact generation on a fresh coordinator", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const storage = new R2BlobObjectStorage(env.SYNC_BLOBS);
    const bytes = new Uint8Array(64).fill(123);
    const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const plan = { ...uploadPlan("r2"), checksum };
    const input = { ...objectRequest(plan), checksum };
    let now = 100;
    let key = "";
    const first = restoredSessions(handle, () => now, {
      download: storage.download.bind(storage),
      exists: storage.exists.bind(storage),
      async putCiphertext(target, buffer, digest) {
        key = target;
        await storage.putCiphertext(target, buffer, digest);
        throw new Error("ack lost");
      },
    });
    await first.uploads.begin(actor, plan);
    await expect(first.uploads.put(actor, input, new Response(bytes).body!)).resolves.toMatchObject(
      { objectState: "writing", changed: false },
    );
    const row = first.stores.objects.read(input.blobId)!;
    expect(key).toBe(`${vaultId}/v3/blocks/${input.blobId}/${row.storageGeneration}`);
    expect(new Uint8Array(await (await env.SYNC_BLOBS.get(key))!.arrayBuffer())).toEqual(bytes);
    now = row.ioUntil!;
    const { uploads, stores } = restoredSessions(handle, () => now, storage);
    await uploads.recoverWrites(now);
    expect(stores.objects.nextWriteAt()).toBeNull();
    expect(stores.uploads.read(input.transferId)).toMatchObject({
      phase: "sealed",
      missingCount: 0,
    });
    expect(stores.state.readStorageUsedBytes()).toBe(64);
    const next = { ...uploadPlan("r2-new"), checksum };
    await uploads.begin(actor, next);
    expect(
      await uploads.put(actor, { ...objectRequest(next), checksum }, new Response(bytes).body!),
    ).toMatchObject({ phase: "sealed", missingCount: 0 });
    expect(stores.state.readStorageUsedBytes()).toBe(128);
  }));

it("waits for a late R2 generation across coordinator restarts before purging", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const storage = new R2BlobObjectStorage(env.SYNC_BLOBS);
    const plan = uploadPlan("late-r2");
    let key = "";
    const first = restoredSessions(handle, () => 100, {
      download: storage.download.bind(storage),
      exists: storage.exists.bind(storage),
      async putCiphertext(target) {
        key = target;
        throw new Error("connection closed");
      },
    });
    await first.uploads.begin(actor, plan);
    await expect(confirmUpload(first.uploads, actor, plan)).resolves.toMatchObject({
      objectState: "writing",
      changed: false,
    });
    const retry = () =>
      restoredSessions(handle, () => 200, storage).uploads.drainWritesForPurge(vaultId);
    await expect(retry()).rejects.toThrow("object_write_pending");
    await env.SYNC_BLOBS.put(key, new Uint8Array(64));
    await retry();
    expect(first.stores.objects.nextWriteAt()).toBeNull();
    expect(first.stores.uploads.read(plan.transferId)?.phase).toBe("open");
    await storage.deleteByPrefix(vaultId + "/");
    expect(await storage.exists(key)).toBe(false);
  }));

it("commits 100 changes including a paged R2 upload, then replays after transfer and history cleanup", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const storage = new R2BlobObjectStorage(env.SYNC_BLOBS);
    const first = restoredSessions(handle, () => 100, storage);
    const direct = uploadPlan("small");
    const paged = { ...uploadPlan("large", "page", 1), entryId: testId("other-entry") };
    const file = await sealUpload(first.uploads, actor, direct);
    const manifest = await sealUpload(first.uploads, actor, paged);
    const renames = Array.from({ length: 98 }, (_, i) => ({
      ...file,
      transferId: undefined,
      mutationId: testId("name-" + i),
      baseRevision: i + 1,
      encryptedMetadata: envelope("sealed-" + i),
    }));
    const request = { mutations: [file, manifest, ...renames] };
    const result = await first.commitV3(actor, request);
    expect(result.broadcastCursor).toBe(100);
    expect(result.results.at(-1)).toMatchObject({ status: "accepted", revision: 99, cursor: 100 });
    expect(handle.db.select().from(mutationReceipts).all()).toHaveLength(100);
    expect(handle.db.select().from(entryVersions).all()).toMatchObject([
      { reason: "auto", sourceRevision: 2 },
    ]);
    first.stores.gc.expireTransfers(100, 100);
    const restarted = restoredSessions(handle, () => 500, storage);
    expect(restarted.stores.uploads.read(paged.transferId)).toBeNull();
    expect(await restarted.uploads.begin(actor, paged)).toMatchObject({
      phase: "receipt",
      cursor: 2,
    });
    expect(await restarted.commitV3(actor, request)).toEqual({ ...result, broadcastCursor: null });
    const [source] = handle.db.select().from(entryVersions).all();
    const restore = {
      ...renames[0],
      versionId: source.versionId,
      mutationId: testId("restore"),
      baseRevision: 99,
    };
    const restored = await restarted.commitV3(actor, { mutations: [restore] });
    expect(restored.results).toMatchObject([
      { revision: 100, restoredFromRevision: 2, cursor: 101 },
    ]);
    restarted.stores.versions.expireEntryVersions(source.expiresAt);
    const late = restoredSessions(handle, () => source.expiresAt);
    expect(late.stores.versions.readRestoreSource(file.entryId, source.versionId)).toBeNull();
    expect(await late.commitV3(actor, { mutations: [restore] })).toEqual({
      ...restored,
      broadcastCursor: null,
    });
    expect(late.stores.state.readStorageUsedBytes()).toBe(4 * 64);
  }));

it("rolls back publication, receipt and transfer completion together on Durable SQLite", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const { stores, uploads, commitV3 } = restoredSessions(handle, () => 100);
    const plan = uploadPlan("rollback");
    const file = await sealUpload(uploads, actor, plan);
    handle.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON mutation_receipts
			BEGIN SELECT RAISE(IGNORE); END`);
    await expect(commitV3(actor, { mutations: [file] })).rejects.toThrow(
      "Could not persist mutation receipt",
    );
    expect(stores.uploads.read(plan.transferId)?.phase).toBe("sealed");
    expect(stores.entries.readEntry(plan.entryId)).toBeNull();
    expect(stores.state.currentCursor()).toBe(0);
    expect(stores.state.readStorageUsedBytes()).toBe(64);
    handle.exec("DROP TRIGGER fail_receipt");
    expect((await commitV3(actor, { mutations: [file] })).broadcastCursor).toBe(1);
  }));

it("streams a published R2 block and a leased page after reopening the Durable SQLite handle", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const storage = new R2BlobObjectStorage(env.SYNC_BLOBS);
    const first = restoredSessions(handle, () => 100, storage);
    const blockRoot = uploadPlan("direct");
    const manifest = { ...uploadPlan("tree", "page", 1), entryId: testId("other") };
    const mutations = [
      await sealUpload(first.uploads, actor, blockRoot),
      await sealUpload(first.uploads, actor, manifest),
    ];
    await first.commitV3(actor, { mutations });
    const lease = { readId: testId("lease"), rootId: manifest.root.blobId };
    await first.downloads.acquire(actor, { ...lease, entryId: manifest.entryId, revision: 1 });
    const { downloads } = restoredSessions(handle, () => 200, storage);
    const ref = { entryId: blockRoot.entryId, revision: 1, rootId: blockRoot.root.blobId };
    const pageId = testId("page-" + manifest.transferId);
    for (const query of [
      { ...ref, objectId: ref.rootId },
      { ...lease, objectId: lease.rootId },
      { ...lease, objectId: pageId },
      { ...lease, objectId: testId("child-" + manifest.transferId), pageId },
    ]) {
      const result = await downloads.get(actor, query);
      expect(new Uint8Array(await new Response(result.body).arrayBuffer())).toEqual(
        new Uint8Array(64),
      );
    }
    await downloads.release(actor, lease);
    await downloads.stopDownloads();
  }));

it("checks the Durable SQLite size separately from the R2 quota without blocking read and cancellation", () =>
  withVault(async (handle, vaultId) => {
    const actor = { ...device, vaultId };
    const baseline = handle.databaseBytes();
    expect(baseline).toBeGreaterThan(0);
    const budget = createMetadataBudget(
      {
        usedBytes: () => handle.databaseBytes(),
        limitBytes: baseline + 200_000,
      },
      () => {},
    );
    const { uploads, stores } = restoredSessions(handle, () => 100, undefined, budget);
    const plan = uploadPlan("capacity", "page", 1);
    const { transferId } = plan;
    await uploads.begin(actor, plan);
    await expect(
      uploads.declare(actor, {
        transferId,
        parentId: plan.root.blobId,
        batch: 0,
        children: [page(testId("large-page"), 1024)],
      }),
    ).rejects.toThrow("metadata_capacity");
    expect((await uploads.status(actor, { transferId })).children).toEqual([]);
    expect(stores.state.readStorageUsedBytes()).toBe(64);
    expect(await uploads.cancel(actor, transferId)).toBe(true);
  }));

it("sees uncommitted growth and space returned by cleanup in Durable SQLite", () =>
  withVault(async (handle) => {
    const before = handle.databaseBytes();
    handle.exec("CREATE TABLE usage_fixture (payload BLOB)");
    handle.db.transaction(() => {
      handle.exec("INSERT INTO usage_fixture VALUES (zeroblob(500000))");
      expect(handle.databaseBytes()).toBeGreaterThan(before + 450_000);
    });
    const after = handle.databaseBytes();
    handle.exec("DELETE FROM usage_fixture");
    expect(handle.databaseBytes()).toBeLessThan(after - 440_000);
  }));
