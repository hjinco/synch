import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
} from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import { confirmUpload, uploadPlan } from "../../../../../test/helpers/upload-sessions";
import { sealUpload } from "../../../../../test/helpers/v3-commit";
import { block, page } from "../../../../../test/helpers/v3-objects";
import { testId } from "../../../../../test/helpers/uuid";
import { createMetadataBudget } from "./metadata-budget";

afterEach(closeAllTestSqliteCoordinators);

async function fixture() {
  const clock = createTestRuntime();
  const logInfo = vi.fn();
  const usedBytes = vi.fn(() => 0);
  const f = await createTestEngine({
    runtime: { ...clock, logInfo },
    databaseCapacity: { usedBytes, limitBytes: 1_000_000 },
  });
  const { uploads, entries } = f.engine;
  const stores = f.sqlite.unitOfWork.stores;
  const used = () => stores.state.readStorageUsedBytes();
  return { ...f, clock, uploads, entries, stores, usedBytes, used, logInfo };
}

it("budgets a new manifest's edges and each fresh page before charging any bytes", async () => {
  const f = await fixture();
  const plan = uploadPlan("large", "page", 1024);
  f.usedBytes.mockReturnValue(500_000);
  await expect(f.uploads.begin(author, plan)).rejects.toThrow("metadata_capacity");
  expect(f.stores.uploads.read(plan.transferId)).toBeNull();
  expect(f.used()).toBe(0);
  const small = uploadPlan("small", "page", 1);
  const input = { transferId: small.transferId, parentId: small.root.blobId, batch: 0 };
  await f.uploads.begin(author, small);
  const p = testId("page");
  const declaration = { ...input, children: [page(p, 1024)] };
  await expect(f.uploads.declare(author, declaration)).rejects.toThrow("metadata_capacity");
  expect(f.stores.objects.read(p)).toBeNull();
  expect(f.stores.objects.countChildren(input.parentId)).toBe(0);
  expect(f.stores.uploads.read(input.transferId)?.missingCount).toBe(1);
  expect(f.used()).toBe(64);
  f.usedBytes.mockReturnValue(0);
  await f.uploads.declare(author, declaration);
  f.usedBytes.mockReturnValue(999_999);
  expect(await f.uploads.declare(author, declaration)).toMatchObject({ replay: true });
  const children = Array.from({ length: 256 }, (_, i) => testId("child" + i))
    .sort()
    .map((id) => block(id));
  await expect(f.uploads.declare(author, { ...input, parentId: p, children })).rejects.toThrow(
    "metadata_capacity",
  );
  expect(f.stores.objects.countChildren(p)).toBe(0);
  expect(f.used()).toBe(128);
  expect(await f.uploads.cancel(author, small.transferId)).toBe(true);
  await f.engine.blobs.runGc(); // detach the page
  expect(f.used()).toBe(64);
  await f.engine.blobs.runGc();
  expect(f.used()).toBe(0);
});

it("checks actual growth in the same transaction and rolls back the journal and quota", async () => {
  const f = await fixture();
  const plan = uploadPlan("inline", "block", 1);
  const input = {
    transferId: plan.transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [block(testId("b"))],
  };
  f.usedBytes.mockReturnValueOnce(0).mockReturnValueOnce(900_001);
  await expect(f.uploads.begin(author, plan)).rejects.toThrow("metadata_capacity");
  expect(f.used()).toBe(0);
  expect(f.stores.uploads.read(plan.transferId)).toBeNull();
  await f.uploads.begin(author, plan);
  f.usedBytes.mockReturnValueOnce(0).mockReturnValueOnce(900_001);
  await expect(f.uploads.declare(author, input)).rejects.toThrow("metadata_capacity");
  expect(f.stores.objects.countChildren(input.parentId)).toBe(0);
  expect(f.used()).toBe(64);
  expect((await f.uploads.declare(author, input)).replay).toBe(false);
});

it("reserves space to publish, read, replay receipts and perform cleanup even after new allocation stops", async () => {
  const f = await fixture();
  const plan = uploadPlan("sealed");
  const mutation = await sealUpload(f.uploads, author, plan);
  f.usedBytes.mockReturnValue(920_000);
  await expect(f.uploads.begin(author, uploadPlan("blocked"))).rejects.toThrow("metadata_capacity");
  await expect(f.uploads.begin(author, uploadPlan("again"))).rejects.toThrow("metadata_capacity");
  expect(f.logInfo).toHaveBeenCalledTimes(1);
  const commit = () => f.entries.commitV3(author, { mutations: [mutation] });
  expect(await commit()).toMatchObject({ cursor: 1, broadcastCursor: 1 });
  await f.engine.blobs.runGc();
  f.usedBytes.mockReturnValue(1_000_000);
  f.usedBytes.mockClear();
  expect(await commit()).toMatchObject({ cursor: 1, broadcastCursor: null });
  expect(await f.uploads.begin(author, plan)).toMatchObject({ phase: "receipt" });
  expect(f.usedBytes).not.toHaveBeenCalled();
  f.blobStorage.download.mockResolvedValueOnce(new Response(new Uint8Array(64)).body);
  const rootId = plan.root.blobId;
  const download = await f.engine.downloads.get(author, {
    rootId,
    objectId: rootId,
    entryId: plan.entryId,
    revision: 1,
  });
  await download.body.cancel();
  expect(f.usedBytes).toHaveBeenCalledTimes(2);
  const rename = {
    ...mutation,
    transferId: undefined,
    mutationId: testId("rename"),
    baseRevision: 1,
  };
  await expect(f.entries.commitV3(author, { mutations: [rename] })).rejects.toThrow(
    "metadata_capacity",
  );
  expect(f.stores.state.currentCursor()).toBe(1);
  f.clock.advanceTo(100 + 86_400_000);
  await f.engine.blobs.runGc();
  expect(f.stores.receipts.read(author.localVaultId, plan.mutationId, 0)).toBeNull();
});

it.each(["estimate", "actual"] as const)(
  "rejects a whole publication batch after the %s exceeds remaining capacity",
  async (stage) => {
    const f = await fixture();
    const a = await sealUpload(f.uploads, author, uploadPlan("a"));
    const b = await sealUpload(f.uploads, author, { ...uploadPlan("b"), entryId: testId("other") });
    if (stage === "estimate") f.usedBytes.mockReturnValueOnce(940_000);
    else f.usedBytes.mockReturnValueOnce(0).mockReturnValueOnce(950_001);
    const commit = () => f.entries.commitV3(author, { mutations: [a, b] });
    await expect(commit()).rejects.toThrow("metadata_capacity");
    expect(f.stores.state.currentCursor()).toBe(0);
    for (const item of [a, b]) {
      expect(f.stores.entries.readEntry(item.entryId)).toBeNull();
      expect(f.stores.receipts.read(author.localVaultId, item.mutationId, 0)).toBeNull();
      expect(f.stores.uploads.read(item.transferId!)?.phase).toBe("sealed");
    }
    expect(await commit()).toMatchObject({ cursor: 2 });
  },
);

it("accounts for previously stored encrypted metadata when capturing history", async () => {
  const f = await fixture();
  const file = await sealUpload(f.uploads, author, uploadPlan("initial"));
  await f.entries.commitV3(author, { mutations: [file] });
  // Simulate a revision saved before the write limit.
  const legacy = envelope("x".repeat(50_000));
  f.sqlite.handle.exec("UPDATE entries SET encrypted_metadata = ?", legacy);
  expect(f.stores.entries.listEntryStates(0, 1, null, 1)[0].encryptedMetadata).toBe(legacy);
  f.usedBytes.mockReturnValue(920_000);
  await expect(
    f.entries.commitV3(author, {
      mutations: [
        {
          entryId: file.entryId,
          baseRevision: 1,
          mutationId: testId("delete"),
          op: "delete",
          encryptedMetadata: envelope("deleted"),
          contentRef: null,
        },
      ],
    }),
  ).rejects.toThrow("metadata_capacity");
  expect(f.stores.state.currentCursor()).toBe(1);
});

it("measures SQLite pages including uncommitted writes and discounts freed pages", async () => {
  const { handle, unitOfWork } = await createSqliteCoordinator();
  const baseline = handle.databaseBytes();
  expect(baseline).toBeGreaterThan(0);
  expect(() =>
    unitOfWork.run(() => {
      handle.exec("CREATE TABLE fixture (payload BLOB)");
      handle.exec("INSERT INTO fixture VALUES (zeroblob(500000))");
      expect(handle.databaseBytes()).toBeGreaterThanOrEqual(baseline + 480_000);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(handle.databaseBytes()).toBe(baseline);
  handle.exec("CREATE TABLE fixture (payload BLOB)");
  handle.exec("INSERT INTO fixture VALUES (zeroblob(500000))");
  const allocated = handle.databaseBytes();
  handle.exec("DELETE FROM fixture");
  expect(handle.databaseBytes()).toBeLessThan(allocated - 450_000);
});

it("rejects invalid limits and fails closed for an invalid usage sample", () => {
  expect(() => createMetadataBudget({ limitBytes: -1, usedBytes: () => 0 }, vi.fn())).toThrow(
    "Invalid",
  );
  const budget = createMetadataBudget({ limitBytes: 1000, usedBytes: () => NaN }, vi.fn());
  expect(() => budget?.verify("vault")).toThrow("metadata_capacity");
});

it("rolls back a growing write pin before storage I/O without blocking a pending or confirmed replay", async () => {
  const f = await fixture();
  const plan = uploadPlan("pin", "block", 1);
  const child = block(testId("pin-child"));
  const { transferId } = plan;
  await f.uploads.begin(author, plan);
  await f.uploads.declare(author, {
    transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [child],
  });
  const put = () => confirmUpload(f.uploads, author, plan, child);
  f.usedBytes.mockReturnValue(900_001);
  await expect(put()).rejects.toThrow("metadata_capacity");
  expect(f.blobStorage.putCiphertext).not.toHaveBeenCalled();
  expect(f.stores.objects.read(child.blobId)).toMatchObject({ cipherSha256: null, ioUntil: null });
  expect(f.stores.objects.nextWriteAt()).toBeNull();
  expect(f.stores.uploads.read(transferId)?.missingCount).toBe(2);
  f.usedBytes.mockReturnValue(0);
  const pending = Promise.withResolvers<"stored">();
  const started = Promise.withResolvers<void>();
  f.blobStorage.putCiphertext.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  const first = put();
  await started.promise;
  f.usedBytes.mockReturnValue(999_999);
  try {
    expect(await put()).toMatchObject({ objectState: "writing", changed: false });
  } finally {
    pending.resolve("stored");
  }
  expect(await first).toMatchObject({ objectState: "live", changed: true });
  expect(await put()).toMatchObject({ objectState: "live", changed: false });
  expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(1);
  expect(f.stores.objects.nextWriteAt()).toBeNull();
  expect(f.stores.uploads.read(transferId)?.missingCount).toBe(1);
});

it("adds the still-undeclared blocks of earlier root batches to the page forecast", async () => {
  const f = await fixture();
  const plan = uploadPlan("many-pages", "page", 257);
  const {
    transferId,
    root: { blobId: parentId },
  } = plan;
  await f.uploads.begin(author, plan);
  const ids = Array.from({ length: 257 }, (_, index) => testId("page-" + index)).sort();
  const first = {
    transferId,
    parentId,
    batch: 0,
    children: ids.slice(0, 256).map((id) => page(id, 3)),
  };
  await f.uploads.declare(author, first);
  expect(f.stores.objects.declaredPageMembers(parentId)).toBe(768);
  // Both batches fit independently, but the combined set will not.
  const last = { transferId, parentId, batch: 1, children: [page(ids[256], 1024)] };
  await expect(f.uploads.declare(author, last)).rejects.toThrow("metadata_capacity");
  expect(f.stores.objects.countChildren(parentId)).toBe(256);
  expect(f.stores.objects.read(ids[256])).toBeNull();
  expect(f.stores.uploads.read(transferId)?.declaredMembers).toBe(256);
  expect((await f.uploads.declare(author, first)).replay).toBe(true);
});

it.each([0, 64])(
  "runs the same bounded GC pause for metadata pressure with payload quota %i",
  async (limit) => {
    const f = await fixture();
    await f.engine.vault.applyPolicy(author.vaultId, {
      storageLimitBytes: limit,
      versionHistoryRetentionDays: 1,
    });
    const discarded = uploadPlan("discarded");
    await f.uploads.begin(author, discarded);
    await f.uploads.cancel(author, discarded.transferId);
    f.usedBytes.mockImplementation(() =>
      f.stores.objects.read(discarded.root.blobId) ? 910_000 : 0,
    );
    const replacement = uploadPlan("replacement");
    expect(await f.uploads.begin(author, replacement)).toMatchObject({ phase: "open" });
    expect(f.blobStorage.deleteMany).toHaveBeenCalledTimes(1);
    expect(f.stores.objects.read(discarded.root.blobId)).toBeNull();
    expect(f.used()).toBe(64);
  },
);

it("keeps a busy initial sync bounded without accumulating closed direct leases", async () => {
  const f = await fixture();
  const plan = uploadPlan("repeated");
  const file = await sealUpload(f.uploads, author, plan);
  await f.entries.commitV3(author, { mutations: [file] });
  const { handle } = f.sqlite;
  const rootId = plan.root.blobId;
  const ref = { entryId: plan.entryId, rootId, objectId: rootId, revision: 1 };
  f.blobStorage.download.mockImplementation(async () => new Response(new Uint8Array(64)).body);
  f.usedBytes.mockImplementation(() => handle.databaseBytes());
  const baseline = handle.databaseBytes();
  const pageSize = f.sqlite.sqlite.query("PRAGMA page_size").values()[0][0] as number;
  f.sqlite.sqlite.exec("PRAGMA max_page_count = " + (baseline / pageSize + 8));
  for (let i = 0; i < 200; i++) {
    const { body } = await f.engine.downloads.get(author, ref);
    await body.cancel();
  }
  expect(handle.exec("SELECT count(*) AS n FROM transfers WHERE direction = 'read'").one().n).toBe(
    0,
  );
  expect(handle.databaseBytes()).toBeLessThanOrEqual(baseline + pageSize);
  f.usedBytes.mockReturnValueOnce(970_000).mockReturnValueOnce(980_000);
  await expect(f.engine.downloads.get(author, ref)).rejects.toThrow("metadata_capacity");
  expect(handle.exec("SELECT count(*) AS n FROM transfers WHERE direction = 'read'").one().n).toBe(
    0,
  );
  expect(f.blobStorage.download).toHaveBeenCalledTimes(200);
});

it("snapshots the declaration and caller across a pressure retry", async () => {
  const f = await fixture();
  const plan = uploadPlan("waiting", "block", 1);
  const discarded = uploadPlan("discarded");
  await f.uploads.begin(author, plan);
  await f.uploads.begin(author, discarded);
  await f.uploads.cancel(author, discarded.transferId);
  f.usedBytes.mockImplementation(() =>
    f.stores.objects.read(discarded.root.blobId) ? 910_000 : 0,
  );
  const hold = f.holdNextDeletion();
  const a = testId("a");
  const b = testId("b");
  const actor = { ...author };
  const declaration = {
    transferId: plan.transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [block(a)],
  };
  const pending = f.uploads.declare(actor, declaration);
  await hold.started;
  actor.localVaultId = testId("other");
  declaration.children[0].blobId = b;
  hold.release();
  expect((await pending).missingIds).toEqual([a]);
  expect(f.stores.objects.read(b)).toBeNull();
  expect((await f.uploads.declare(author, { ...declaration, children: [block(a)] })).replay).toBe(
    true,
  );
});
