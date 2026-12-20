import { Buffer } from "node:buffer";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { block, page } from "../../../../../test/helpers/v3-objects";
import { testId } from "../../../../../test/helpers/uuid";
import {
  confirmUpload,
  objectRequest,
  uploadPlan,
} from "../../../../../test/helpers/upload-sessions";
import { SqliteUploadStore } from "../../adapters/sqlite/upload-store";
import { SqliteV3ObjectStore } from "../../adapters/sqlite/v3-object-store";
import {
  blobs,
  coordinatorState,
  mutationReceipts,
  objectMembers,
  transfers,
} from "../../../db/do";
import { V3_UPLOAD_IDLE_MS as day } from "../../domain/blobs/v3-objects";

afterEach(closeAllTestSqliteCoordinators);

async function fixture() {
  const f = await createGcFixture();
  const { db } = f.sqlite.handle;
  const { uploads } = f.engine;
  const snapshot = () => ({
    rows: db.select().from(blobs).all(),
    edges: db.select().from(objectMembers).all(),
    sessions: db.select().from(transfers).all(),
    state: db.select().from(coordinatorState).get(),
  });
  return { ...f, db, uploads, snapshot };
}

it("honors cancellation while a plan is hashing without cancelling another device or a later retry", async () => {
  const { uploads, usage, snapshot } = await fixture();
  const manifest = uploadPlan("cancel", "block", 1);
  const pending = uploads.begin(author, manifest);
  const cancelled = uploads.cancel(author, manifest.transferId);
  const retried = uploads.begin(author, manifest);
  await expect(pending).rejects.toThrow("upload_cancelled");
  expect(await cancelled).toBe(false);
  await expect(retried).resolves.toMatchObject({ phase: "open" });
  expect(snapshot().sessions).toHaveLength(1);
  expect(usage()).toBe(manifest.root.sizeBytes);

  const other = uploadPlan("other", "block", 1);
  const admitted = uploads.begin(author, other);
  await uploads.cancel({ ...author, localVaultId: testId("different") }, other.transferId);
  await expect(admitted).resolves.toMatchObject({ phase: "open" });
  expect(snapshot().sessions).toHaveLength(2);
});

it("reserves once under concurrent retries and seals a direct block exactly once", async () => {
  const { uploads, clock, usage, snapshot, alarm } = await fixture();
  const plan = uploadPlan("note");
  const transferId = plan.transferId;
  const results = await Promise.all(Array.from({ length: 5 }, () => uploads.begin(author, plan)));
  for (const result of results)
    expect(result).toMatchObject({
      phase: "open",
      expiresAt: 100 + day,
      missingCount: 1,
      root: { state: "missing" },
    });
  expect(alarm.getAlarm()).toBe(100 + day);
  expect(usage()).toBe(64);
  expect(snapshot().state?.usageEpoch).toBe(1);
  expect(snapshot().sessions).toHaveLength(1);
  await expect(uploads.seal(author, transferId)).rejects.toThrow("invalid_root_kind");
  clock.advanceTo(500);
  const changed = new Uint8Array(plan.root.sizeBytes).fill(1);
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", changed));
  const wrong = { ...objectRequest(plan), checksum };
  await expect(uploads.put(author, wrong, new Response(changed).body!)).rejects.toThrow(
    "checksum_mismatch",
  );
  const generation = snapshot().rows[0].storageGeneration;
  await expect(confirmUpload(uploads, author, plan)).resolves.toMatchObject({
    phase: "sealed",
    missingCount: 0,
    changed: true,
    expiresAt: 500 + day,
  });
  const sealed = snapshot();
  clock.advanceTo(600);
  await expect(uploads.begin(author, plan)).resolves.toMatchObject({
    phase: "sealed",
    expiresAt: 500 + day,
  });
  await expect(confirmUpload(uploads, author, plan)).resolves.toMatchObject({ changed: false });
  expect(snapshot()).toEqual(sealed);
  expect(sealed.state?.currentCursor).toBe(0);
  expect(await uploads.cancel(author, transferId)).toBe(true);
  expect(await uploads.cancel(author, transferId)).toBe(false);
  await expect(uploads.begin(author, plan)).rejects.toThrow("upload_closed");
  const reuse = { ...uploadPlan("reuse"), root: plan.root, reuseRoot: true, checksum: undefined };
  await expect(uploads.begin(author, reuse)).resolves.toMatchObject({
    phase: "sealed",
    missingCount: 0,
  });
  expect(snapshot().rows[0].storageGeneration).toBe(generation);
  expect(usage()).toBe(64);
});

it("rejects changed fingerprints and conflicting writers without touching the original upload", async () => {
  const { uploads, snapshot } = await fixture();
  const plan = uploadPlan("first");
  await uploads.begin(author, plan);
  const before = snapshot();
  const second = uploadPlan("second");
  for (const changed of [
    { ...plan, baseRevision: 1 },
    { ...plan, mutationId: second.mutationId },
    { ...plan, entryId: testId("another") },
    { ...plan, checksum: new Uint8Array(32) },
    { ...plan, root: { ...plan.root, sizeBytes: 65 } },
    { ...plan, root: second.root },
    { ...second, root: plan.root },
    { ...second, mutationId: plan.mutationId },
  ])
    await expect(uploads.begin(author, changed)).rejects.toThrow("upload_conflict");
  await expect(uploads.begin(author, { ...second, baseRevision: 1 })).rejects.toThrow(
    "stale_revision",
  );
  expect(snapshot()).toEqual(before);
});

it("checks an upload receipt before the current revision and never recreates a committed transfer", async () => {
  const { uploads, db, snapshot, clock } = await fixture();
  const plan = uploadPlan("receipt");
  await uploads.begin(author, plan);
  await confirmUpload(uploads, author, plan);
  const stored = snapshot().sessions[0];
  db.update(transfers).set({ phase: "committed" }).run();
  db.insert(mutationReceipts)
    .values({
      userId: author.userId,
      localVaultId: author.localVaultId,
      entryId: plan.entryId,
      mutationId: plan.mutationId,
      requestHash: Buffer.alloc(32),
      uploadRequestHash: stored.requestHash,
      revision: 2,
      cursor: 17,
      expiresAt: 300,
    })
    .run();
  expect(await uploads.cancel(author, plan.transferId)).toBe(false);
  db.delete(transfers).run();
  const before = snapshot();
  await expect(uploads.begin(author, plan)).resolves.toEqual({
    phase: "receipt",
    transferId: plan.transferId,
    revision: 2,
    cursor: 17,
  });
  await expect(uploads.begin(author, { ...plan, transferId: testId("new") })).rejects.toThrow(
    "upload_conflict",
  );
  await expect(uploads.begin(author, { ...plan, checksum: new Uint8Array(32) })).rejects.toThrow(
    "upload_conflict",
  );
  await expect(uploads.begin({ ...author, userId: "other" }, plan)).rejects.toThrow(
    "upload_forbidden",
  );
  db.update(mutationReceipts).set({ uploadRequestHash: null }).run();
  await expect(uploads.begin(author, plan)).rejects.toThrow("upload_conflict");
  expect(snapshot()).toEqual(before);
  clock.advanceTo(300);
  await expect(uploads.begin(author, plan)).rejects.toThrow("object_conflict");
  expect(snapshot()).toEqual(before);
});

it("fences other callers, stale authentication, pauses, and activity after shutdown", async () => {
  const { engine, uploads, snapshot, sqlite } = await fixture();
  const plan = uploadPlan("access", "block", 1);
  const { transferId } = plan;
  await uploads.begin(author, plan);
  const before = snapshot();
  for (const other of [
    { ...author, userId: "another" },
    { ...author, localVaultId: testId("other") },
  ]) {
    await expect(uploads.begin(other, plan)).rejects.toThrow("upload_forbidden");
    await expect(uploads.status(other, { transferId })).rejects.toThrow("upload_forbidden");
    await expect(
      uploads.declare(other, {
        transferId,
        parentId: plan.root.blobId,
        batch: 0,
        children: [block(testId("b"))],
      }),
    ).rejects.toThrow("upload_forbidden");
    await expect(confirmUpload(uploads, other, plan)).rejects.toThrow("upload_forbidden");
    await expect(uploads.renew(other, transferId)).rejects.toThrow("upload_forbidden");
    await expect(uploads.seal(other, transferId)).rejects.toThrow("upload_forbidden");
    await expect(uploads.cancel(other, transferId)).rejects.toThrow("upload_forbidden");
  }
  await expect(
    uploads.status({ ...author, vaultId: testId("wrong") }, { transferId }),
  ).rejects.toThrow("vault_mismatch");
  await expect(uploads.status({ ...author, authExpiresAt: 100 }, { transferId })).rejects.toThrow(
    "invalid_token",
  );
  expect(snapshot()).toEqual(before);
  sqlite.cursorStore.pauseSync(100, "repair");
  await expect(uploads.begin(author, plan)).rejects.toMatchObject({ code: "sync_paused" });
  sqlite.cursorStore.clearSyncPause();
  await engine.stopMaintenance();
  await expect(uploads.status(author, { transferId })).rejects.toThrow("not_found");
});

it("renews explicitly, rejects expiry at equality and releases both expired writer slots", async () => {
  const { uploads, clock, snapshot, engine, usage } = await fixture();
  const plan = uploadPlan("expired");
  const { transferId } = plan;
  const other = uploadPlan("also-expired");
  await uploads.begin(author, plan);
  await uploads.begin(author, other);
  await confirmUpload(uploads, author, other);
  clock.advanceTo(300);
  expect(await uploads.renew(author, transferId)).toMatchObject({ expiresAt: 300 + day });
  clock.advanceTo(299 + day);
  expect(await uploads.status(author, { transferId })).toMatchObject({ expiresAt: 300 + day });
  clock.advanceTo(300 + day);
  await expect(uploads.renew(author, transferId)).rejects.toThrow("upload_expired");
  await expect(uploads.begin(author, plan)).rejects.toThrow("upload_expired");
  const replacement = {
    ...uploadPlan("replacement"),
    mutationId: plan.mutationId,
    root: other.root,
    reuseRoot: true,
    checksum: undefined,
  };
  await expect(uploads.begin(author, replacement)).resolves.toMatchObject({ phase: "sealed" });
  expect(snapshot().sessions.filter((s) => s.phase === "closed")).toHaveLength(2);
  await engine.blobs.runGc();
  expect(usage()).toBe(64);
  expect(snapshot().sessions).toMatchObject([
    { transferId: replacement.transferId, phase: "sealed" },
  ]);
});

it("shares one staged block, freezes confirmed pages, and replays after seal without extending expiry", async () => {
  const { uploads, usage, snapshot, clock } = await fixture();
  const plan = uploadPlan("manifest", "page", 2);
  const { transferId, root } = plan;
  const [p, q] = [testId("p"), testId("q")].sort();
  const b = testId("block");
  const rootBatch = { transferId, parentId: root.blobId, batch: 0, children: [page(p), page(q)] };
  const first = { transferId, parentId: p, batch: 0, children: [block(b)] };
  const second = { transferId, parentId: q, batch: 0, children: [block(b, "reuse")] };
  await uploads.begin(author, plan);
  await uploads.declare(author, rootBatch);
  await expect(uploads.declare(author, second)).rejects.toThrow("batch_out_of_order");
  await expect(
    uploads.declare(author, { ...rootBatch, children: [page(p, 2), page(q)] }),
  ).rejects.toThrow("declaration_conflict");
  expect(await uploads.declare(author, first)).toMatchObject({ missingIds: [b], replay: false });
  await expect(confirmUpload(uploads, author, plan, page(p))).rejects.toThrow("page_incomplete");
  expect(await uploads.declare(author, second)).toMatchObject({ missingIds: [b] });
  expect(usage()).toBe(4 * 64);
  await expect(confirmUpload(uploads, author, plan, block(b))).rejects.toThrow(
    "invalid_object_path",
  );
  await expect(confirmUpload(uploads, author, plan, block(testId("unknown")), p)).rejects.toThrow(
    "invalid_object_path",
  );
  await expect(confirmUpload(uploads, author, plan)).rejects.toThrow("manifest_incomplete");
  await expect(uploads.seal(author, transferId)).rejects.toThrow("manifest_incomplete");
  expect(await confirmUpload(uploads, author, plan, block(b), p)).toMatchObject({
    missingCount: 3,
  });
  expect(await confirmUpload(uploads, author, plan, block(b), q)).toMatchObject({
    changed: false,
    missingCount: 3,
  });
  await confirmUpload(uploads, author, plan, page(p));
  await confirmUpload(uploads, author, plan, page(q));
  expect(await confirmUpload(uploads, author, plan)).toMatchObject({
    phase: "open",
    missingCount: 0,
  });
  clock.advanceTo(200);
  const sealed = await uploads.seal(author, transferId);
  expect(sealed).toMatchObject({ phase: "sealed", missingCount: 0, expiresAt: 200 + day });
  const before = snapshot();
  clock.advanceTo(300);
  for (const batch of [rootBatch, first, second]) {
    expect(await uploads.declare(author, batch)).toEqual({
      replay: true,
      missingIds: [],
      nextBatch: 1,
    });
  }
  expect(await uploads.status(author, { transferId, parentId: q })).toMatchObject({
    children: [{ intent: "reuse", blobId: b, state: "live" }],
  });
  expect(await uploads.seal(author, transferId)).toEqual(sealed);
  expect(snapshot()).toEqual(before);

  const next = uploadPlan("new-manifest", "page", 1);
  await uploads.begin(author, next);
  const reuse = {
    transferId: next.transferId,
    parentId: next.root.blobId,
    batch: 0,
    children: [page(p, "reuse")],
  };
  expect(await uploads.declare(author, reuse)).toMatchObject({ missingIds: [] });
  expect(usage()).toBe(5 * 64);
  await expect(
    uploads.status(author, { transferId: next.transferId, parentId: p }),
  ).rejects.toThrow("invalid_parent");
  await expect(uploads.declare(author, { ...first, transferId: next.transferId })).rejects.toThrow(
    "invalid_parent",
  );
  await expect(confirmUpload(uploads, author, next, block(b), p)).rejects.toThrow("invalid_parent");
  await confirmUpload(uploads, author, next);
  expect(await uploads.seal(author, next.transferId)).toMatchObject({ phase: "sealed" });
});

it("seeks a 257-member declaration by batch, scopes cursors and rejects gaps or changed input", async () => {
  const { uploads, usage, clock, snapshot } = await fixture();
  const plan = uploadPlan("paged", "page", 257);
  const { transferId } = plan;
  const pages = Array.from({ length: 257 }, (_, i) => testId("page-" + i))
    .sort()
    .map((id) => page(id));
  const initial = {
    transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: pages.slice(0, 256),
  };
  const final = { ...initial, batch: 1, children: pages.slice(256) };
  await uploads.begin(author, plan);
  await expect(uploads.declare(author, final)).rejects.toThrow("batch_out_of_order");
  for (const children of [
    pages,
    pages.slice(0, 255),
    pages.slice(0, 256).reverse(),
    [pages[0], ...pages.slice(0, 255)],
  ]) {
    await expect(uploads.declare(author, { ...initial, children })).rejects.toThrow(
      "invalid_declaration",
    );
  }
  clock.advanceTo(200);
  expect(await uploads.declare(author, initial)).toMatchObject({ nextBatch: 1 });
  await expect(uploads.declare(author, { ...final, children: [pages[0]] })).rejects.toThrow(
    "batch_out_of_order",
  );
  await expect(
    uploads.declare(author, {
      transferId,
      parentId: pages[0].blobId,
      batch: 0,
      children: [block(testId("early"))],
    }),
  ).rejects.toThrow("batch_out_of_order");
  await uploads.declare(author, final);
  const before = snapshot();
  clock.advanceTo(250);
  const start = await uploads.status(author, { transferId });
  expect(start).toMatchObject({ nextBatch: 2, expiresAt: 200 + day, declaredMembers: 257 });
  expect(start.children.map((c) => c.blobId)).toEqual(initial.children.map((c) => c.blobId));
  const after = start.after!;
  expect(await uploads.status(author, { transferId, after })).toMatchObject({
    children: [{ ...pages[256], state: "missing" }],
    after: null,
  });
  for (const bad of [
    { ...after, transferId: testId("other") },
    { ...after, parentId: pages[0].blobId },
    { ...after, batch: -1 },
    { ...after, batch: 2 },
  ]) {
    await expect(uploads.status(author, { transferId, after: bad })).rejects.toThrow(
      "invalid_cursor",
    );
  }
  expect(await uploads.declare(author, initial)).toMatchObject({ replay: true, nextBatch: 2 });
  expect(snapshot()).toEqual(before);
  expect(usage()).toBe(258 * 64);
});

it("rolls back a failed late member and retries the original batch after quota reclamation", async () => {
  const { uploads, snapshot, usage, limit } = await fixture();
  const old = uploadPlan("cancel");
  await uploads.begin(author, old);
  const plan = uploadPlan("inline", "block", 2);
  await uploads.begin(author, plan);
  const [a, b] = [testId("a"), testId("b")].sort();
  const batch = {
    transferId: plan.transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [block(a), block(b)],
  };
  const before = snapshot();
  await expect(
    uploads.declare(author, { ...batch, children: [block(a), block(b, "reuse")] }),
  ).rejects.toThrow("object_reuse_mismatch");
  expect(snapshot()).toEqual(before);
  await limit(3 * 64);
  await expect(uploads.declare(author, batch)).rejects.toThrow("quota_exceeded");
  expect(usage()).toBe(2 * 64);
  expect(snapshot().edges).toEqual([]);
  await uploads.cancel(author, old.transferId);
  expect(await uploads.declare(author, batch)).toMatchObject({ missingIds: [a, b] });
  expect(usage()).toBe(3 * 64);
  expect(snapshot().edges).toHaveLength(2);
});

it("keeps an outstanding write pinned across cancellation and rejects a late completion", async () => {
  const { uploads, usage, blobStorage, engine, clock, sqlite } = await fixture();
  const plan = uploadPlan("pending");
  await uploads.begin(author, plan);
  blobStorage.putCiphertext.mockRejectedValueOnce(new Error("lost response"));
  await expect(confirmUpload(uploads, author, plan)).resolves.toMatchObject({
    objectState: "writing",
    changed: false,
  });
  const { ioUntil } = sqlite.unitOfWork.stores.objects.read(plan.root.blobId)!;
  expect(ioUntil).not.toBeNull();
  clock.advanceTo(ioUntil! + 1);
  expect(await confirmUpload(uploads, author, plan)).toMatchObject({
    objectState: "writing",
    changed: false,
  });
  await uploads.cancel(author, plan.transferId);
  await expect(confirmUpload(uploads, author, plan)).rejects.toThrow("upload_closed");
  await engine.blobs.runGc();
  await expect(confirmUpload(uploads, author, plan)).rejects.toThrow("upload_not_found");
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(1);
  expect(usage()).toBe(64);
});

it("validates the request before reserving, then binds a snapshot of the hash and checksum", async () => {
  const { uploads, snapshot, usage } = await fixture();
  const plan = uploadPlan("snapshot");
  const before = snapshot();
  for (const invalid of [
    { ...plan, baseRevision: -1 },
    { ...plan, baseRevision: 1.1 },
    { ...plan, expectedMembers: 1 },
    { ...plan, checksum: undefined },
    { ...plan, checksum: new Uint8Array(31) },
    { ...plan, root: { ...plan.root, sizeBytes: 31 } },
    { ...plan, root: page(testId("page")) },
    { ...uploadPlan("inline", "block", 1), reuseRoot: true },
    uploadPlan("empty", "block", 0),
    uploadPlan("over", "page", 1025),
  ])
    await expect(uploads.begin(author, invalid)).rejects.toThrow("invalid_upload");
  expect(snapshot()).toEqual(before);
  const pending = uploads.begin(author, plan);
  plan.root.sizeBytes = 65;
  plan.checksum!.fill(2);
  await pending;
  const original = uploadPlan("snapshot");
  await expect(uploads.begin(author, original)).resolves.toMatchObject({ root: { sizeBytes: 64 } });
  await expect(uploads.begin(author, plan)).rejects.toThrow("upload_conflict");
  await confirmUpload(uploads, author, original);
  await uploads.cancel(author, original.transferId);
  const reuse = { ...uploadPlan("reuse"), root: original.root, reuseRoot: true };
  await expect(uploads.begin(author, { ...reuse, checksum: plan.checksum })).rejects.toThrow(
    "checksum_mismatch",
  );
  expect(snapshot().rows[0].state).toBe("pending_delete");
  await expect(uploads.begin(author, reuse)).resolves.toMatchObject({ phase: "sealed" });
  expect(usage()).toBe(64);
});

it("checks every field on replay and never reports an unresolved PUT as safe to resend", async () => {
  const { uploads, blobStorage, snapshot, clock, engine, sqlite } = await fixture();
  const plan = uploadPlan("replay", "block", 1);
  const b = testId("member");
  const batch = {
    transferId: plan.transferId,
    parentId: plan.root.blobId,
    children: [block(b)],
    batch: 0,
  };
  await uploads.begin(author, plan);
  await uploads.declare(author, batch);
  blobStorage.putCiphertext.mockRejectedValueOnce(new Error("lost response"));
  await expect(confirmUpload(uploads, author, plan, block(b))).resolves.toMatchObject({
    objectState: "writing",
    changed: false,
  });
  clock.advanceTo(sqlite.unitOfWork.stores.objects.read(b)!.ioUntil!);
  const before = snapshot();
  for (const changed of [
    block(b, "reuse"),
    block(testId("other")),
    { ...block(b), sizeBytes: 63 },
  ]) {
    await expect(uploads.declare(author, { ...batch, children: [changed] })).rejects.toThrow(
      "declaration_conflict",
    );
  }
  expect(await uploads.declare(author, batch)).toMatchObject({ missingIds: [], replay: true });
  expect(await uploads.status(author, { transferId: plan.transferId })).toMatchObject({
    missingCount: 2,
    children: [{ blobId: b, state: "writing" }],
  });
  expect(snapshot()).toEqual(before);
  await expect(confirmUpload(uploads, author, plan, block(b), testId("extra"))).rejects.toThrow(
    "invalid_parent",
  );
  await expect(
    confirmUpload(uploads, author, plan, { ...block(b), sizeBytes: 65 }),
  ).rejects.toThrow("invalid_object");
  blobStorage.download.mockResolvedValueOnce(new Response(new Uint8Array(64)).body!);
  await engine.maintenance.run();
  const result = await confirmUpload(uploads, author, plan, block(b));
  expect(result.missingCount).toBe(1);
  expect(snapshot().rows.find((row) => row.blobId === b)?.ioUntil).toBeNull();
});

it("reads the upload and each object once per new page declaration or live block retry", async () => {
  const { uploads, blobStorage } = await fixture();
  const plan = uploadPlan("reads", "page", 1);
  const { transferId, root } = plan;
  const p = page(testId("p"));
  const b = block(testId("b"));
  await uploads.begin(author, plan);
  await uploads.declare(author, { transferId, parentId: root.blobId, batch: 0, children: [p] });

  using transfers = vi.spyOn(SqliteUploadStore.prototype, "read");
  using objects = vi.spyOn(SqliteV3ObjectStore.prototype, "read");
  using ownership = vi.spyOn(SqliteV3ObjectStore.prototype, "ownsPage");
  await uploads.declare(author, { transferId, parentId: p.blobId, batch: 0, children: [b] });
  expect(transfers).toHaveBeenCalledOnce();
  expect(objects.mock.calls.flat()).toEqual([root.blobId, p.blobId]);
  expect(ownership).toHaveBeenCalledOnce();

  await confirmUpload(uploads, author, plan, b, p.blobId);
  transfers.mockClear();
  objects.mockClear();
  ownership.mockClear();
  expect(await confirmUpload(uploads, author, plan, b, p.blobId)).toMatchObject({
    changed: false,
    objectState: "live",
  });
  expect(transfers).toHaveBeenCalledOnce();
  expect(objects.mock.calls.flat()).toEqual([root.blobId, p.blobId, b.blobId]);
  expect(ownership).toHaveBeenCalledOnce();
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});
