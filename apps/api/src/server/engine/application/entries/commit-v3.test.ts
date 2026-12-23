import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import {
  author,
  createGcFixture,
  createTestEngine,
} from "../../../../../test/helpers/vault-engine";
import { commitMutation, sealUpload } from "../../../../../test/helpers/v3-commit";
import {
  confirmUpload,
  restoredSessions,
  uploadPlan,
} from "../../../../../test/helpers/upload-sessions";
import { testId } from "../../../../../test/helpers/uuid";
import {
  openExclusiveSqliteConnection,
  SqliteCoordinatorStorageHandle,
} from "../../../../deploy/runtimes/bun/storage-handle";
import {
  blobs,
  coordinatorState,
  entries,
  entryVersions,
  maintenanceJobs,
  mutationReceipts,
  transfers,
} from "../../../db/do";
import { RECEIPT_TTL_MS, type V3Mutation } from "../../domain/replication/v3-mutation";

afterEach(closeAllTestSqliteCoordinators);

async function fixture() {
  const f = await createGcFixture();
  const {
    uploads,
    entries: { commitV3 },
  } = f.engine;
  const { db } = f.sqlite.handle;
  const stores = f.sqlite.unitOfWork.stores;
  const snapshot = () => ({
    entries: db.select().from(entries).all(),
    versions: db.select().from(entryVersions).all(),
    blobs: db.select().from(blobs).all(),
    receipts: db.select().from(mutationReceipts).all(),
    transfers: db.select().from(transfers).all(),
    state: db.select().from(coordinatorState).get(),
    jobs: db.select().from(maintenanceJobs).all(),
  });
  const plan = uploadPlan("first");
  const seal = (input = plan) => sealUpload(uploads, author, input);
  const commit = (...mutations: V3Mutation[]) => commitV3(author, { mutations });
  return { ...f, plan, seal, uploads, stores, snapshot, commit, commitV3 };
}

it("rejects only oversized metadata and keeps the sealed upload available for correction", async () => {
  const f = await fixture();
  const first = await f.seal();
  const second = await f.seal({ ...uploadPlan("other"), entryId: testId("other-entry") });
  const exact = envelope("small").padEnd(8192);
  const result = await f.commit(
    { ...first, encryptedMetadata: exact + " " },
    { ...second, encryptedMetadata: exact },
  );
  expect(result).toMatchObject({
    cursor: 1,
    results: [{ status: "rejected", code: "metadata_too_large" }, { status: "accepted" }],
  });
  expect(f.snapshot().receipts).toHaveLength(1);
  expect(f.stores.entries.readEntry(first.entryId)).toBeNull();
  expect(f.stores.uploads.read(first.transferId!)?.phase).toBe("sealed");
  expect(await f.commit(first)).toMatchObject({ cursor: 2, results: [{ status: "accepted" }] });
});

it("publishes direct and paged roots together, drops transfer pins and replays after GC", async () => {
  const f = await fixture();
  const paged = { ...uploadPlan("paged", "page", 1), entryId: testId("second-entry") };
  const batch = [await f.seal(), await f.seal(paged)];
  const exists = vi.spyOn(f.blobStorage, "exists");
  const original = await f.commit(...batch);
  expect(original).toEqual({
    cursor: 2,
    broadcastCursor: 2,
    results: batch.map(({ entryId, mutationId }, i) => ({
      entryId,
      mutationId,
      status: "accepted",
      cursor: i + 1,
      revision: 1,
    })),
  });
  expect(exists).not.toHaveBeenCalled();
  expect(f.usage()).toBe(4 * 64);
  const snapshot = f.snapshot();
  expect(snapshot.entries.map((e) => e.blobId)).toEqual(batch.map((m) => m.contentRef!.rootId));
  expect(snapshot.versions).toHaveLength(0);
  expect(snapshot.state?.currentCursor).toBe(2);
  expect(snapshot.receipts).toHaveLength(2);
  for (const plan of [f.plan, paged]) {
    const transfer = f.stores.uploads.read(plan.transferId)!;
    expect(transfer).toMatchObject({ phase: "committed", expiresAt: f.clock.now() });
    const receipt = f.stores.receipts.read(author.localVaultId, plan.mutationId, f.clock.now())!;
    expect(receipt.uploadRequestHash).toEqual(transfer.requestHash);
    expect(receipt.expiresAt).toBe(f.clock.now() + RECEIPT_TTL_MS);
    expect(await f.uploads.cancel(author, plan.transferId)).toBe(false);
  }
  f.clock.advanceTo(1_000);
  await f.engine.blobs.runGc();
  const cleaned = f.snapshot();
  expect(cleaned.transfers).toEqual([]);
  expect(cleaned.blobs).toHaveLength(4);
  expect(cleaned.blobs.every((b) => b.state === "live")).toBe(true);
  expect(await f.commit(...batch)).toEqual({ ...original, broadcastCursor: null });
  expect(await f.uploads.begin(author, paged)).toMatchObject({
    phase: "receipt",
    revision: 1,
    cursor: 2,
  });
  await expect(f.uploads.begin(author, { ...paged, transferId: testId("other") })).rejects.toThrow(
    "upload_conflict",
  );
  expect(f.snapshot()).toEqual(cleaned);
});

it("compares the complete request before checking a superseded base or a missing transfer", async () => {
  const f = await fixture();
  const original = await f.seal();
  await f.commit(original);
  const next = await f.seal({ ...uploadPlan("later"), baseRevision: 1 });
  await f.commit(next);
  await f.engine.blobs.runGc();
  const before = f.snapshot();
  const ref = original.contentRef!;
  const changed = [
    { ...original, entryId: testId("elsewhere") },
    { ...original, baseRevision: 2 },
    { ...original, contentRef: { ...ref, rootId: testId("other") } },
    { ...original, contentRef: { ...ref, rootKind: "manifest" as const } },
    { ...original, encryptedMetadata: envelope("other") },
    { ...original, transferId: testId("other") },
    { ...original, transferId: undefined, versionId: testId("version") },
    { ...original, transferId: undefined, op: "delete" as const, contentRef: null },
  ];
  const response = await f.commit(...changed, original);
  expect(response.results.slice(0, -1)).toEqual(
    changed.map(() => expect.objectContaining({ code: "mutation_conflict" })),
  );
  expect(response).toMatchObject({ cursor: 1, broadcastCursor: null });
  expect(response.results.at(-1)).toMatchObject({ status: "accepted", revision: 1 });
  expect(f.snapshot()).toEqual(before);
});

it("serializes simultaneous retries and competing edits without cursor gaps", async () => {
  const f = await fixture();
  const original = await f.seal();
  const replies = await Promise.all(Array.from({ length: 6 }, () => f.commit(original)));
  expect(replies.filter((reply) => reply.broadcastCursor !== null)).toHaveLength(1);
  for (const reply of replies) expect(reply.results).toEqual(replies[0].results);
  const changes = await Promise.all(
    ["a", "b"].map((label) => f.seal({ ...uploadPlan(label), baseRevision: 1 })),
  );
  const edits = await Promise.all(changes.map((change) => f.commit(change)));
  expect(edits.flatMap((e) => e.results)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ status: "accepted", revision: 2, cursor: 2 }),
      expect.objectContaining({
        code: "stale_revision",
        expectedBaseRevision: 2,
        receivedBaseRevision: 1,
      }),
    ]),
  );
  const after = f.snapshot();
  expect(after.versions).toHaveLength(1);
  expect(after.receipts).toHaveLength(2);
  expect(after.transfers.filter((t) => t.phase === "sealed")).toHaveLength(1);
  expect(after.state?.currentCursor).toBe(2);
});

it("applies accepted siblings in order with no second effect for repeated IDs", async () => {
  const f = await fixture();
  const file = await f.seal();
  const rename = {
    ...file,
    transferId: undefined,
    baseRevision: 1,
    mutationId: testId("rename"),
    encryptedMetadata: envelope("name"),
  };
  const response = await f.commit(
    file,
    file,
    { ...file, encryptedMetadata: envelope("changed") },
    rename,
    rename,
  );
  expect(response.results).toMatchObject([
    { cursor: 1 },
    { cursor: 1 },
    { code: "mutation_conflict" },
    { cursor: 2 },
    { cursor: 2 },
  ]);
  expect(response.broadcastCursor).toBe(2);
  expect(f.snapshot().receipts).toHaveLength(2);
  expect(f.stores.entries.readEntry(file.entryId)?.encryptedMetadata).toBe(
    rename.encryptedMetadata,
  );
});

it("rejects mixed formats, malformed tombstones, page roots and oversized batches before the first write", async () => {
  const f = await fixture();
  const file = await f.seal();
  const before = f.snapshot();
  const tombstone = { ...file, transferId: undefined, op: "delete", contentRef: null };
  for (const invalid of [
    { ...file, blobId: file.contentRef!.rootId },
    { ...tombstone, blobId: null },
    { ...tombstone, contentRef: undefined },
    { ...file, op: "delete" },
    { ...file, contentRef: null },
    { ...file, versionId: testId("version") },
    { ...file, contentRef: { ...file.contentRef, rootKind: "page" } },
    { ...file, contentRef: { ...file.contentRef, rootKind: "whole" } },
    { ...file, contentRef: { ...file.contentRef, blobId: file.contentRef!.rootId } },
    { ...file, encryptedMetadata: "pre\ud800post" },
    { ...file, encryptedMetadata: "pre\0post" },
    { ...file, encryptedMetadata: " " },
    { ...file, baseRevision: -1 },
    { ...file, baseRevision: 0.25 },
  ])
    await expect(f.commit(file, invalid as V3Mutation)).rejects.toThrow("invalid_mutations");
  await expect(f.commit()).rejects.toThrow("invalid_mutations");
  await expect(f.commit(...Array(101).fill(file))).rejects.toThrow("invalid_mutations");
  expect(f.snapshot()).toEqual(before);
});

it("rejects a malformed ID anywhere in the batch before writing the first item", async () => {
  const f = await fixture();
  const file = await f.seal();
  const before = f.snapshot();
  const rename = { ...file, baseRevision: 1, transferId: undefined, mutationId: testId("rename") };
  for (const id of [
    "bad-id",
    file.entryId.toUpperCase(),
    file.entryId + " ",
    "00000000-0000-0000-0000-000000000001",
  ]) {
    for (const invalid of [
      { ...rename, mutationId: id },
      { ...rename, entryId: id },
      { ...rename, versionId: id },
      { ...rename, transferId: id },
      { ...rename, contentRef: { ...file.contentRef!, rootId: id } },
    ])
      await expect(f.commit(file, invalid)).rejects.toThrow("invalid_mutations");
  }
  expect(f.snapshot()).toEqual(before);
});

it("binds the lease to the caller, mutation, base, entry, kind and root, and requires a sealed upload", async () => {
  const f = await fixture();
  const file = commitMutation(f.plan);
  await f.uploads.begin(author, f.plan);
  expect((await f.commit(file)).results).toMatchObject([{ code: "upload_not_sealed" }]);
  await confirmUpload(f.uploads, author, f.plan);
  const before = f.snapshot();
  const result = await f.commit(
    { ...file, mutationId: testId("other") },
    { ...file, entryId: testId("other") },
    { ...file, transferId: testId("other") },
    { ...file, contentRef: { ...file.contentRef!, rootKind: "manifest" } },
    { ...file, contentRef: { ...file.contentRef!, rootId: testId("unknown") } },
    { ...file, baseRevision: 2 },
    { ...file, transferId: undefined },
  );
  expect(result.results.map((r) => r.status === "rejected" && r.code)).toEqual([
    "invalid_upload",
    "invalid_upload",
    "invalid_upload",
    "invalid_upload",
    "invalid_upload",
    "stale_revision",
    "mutation_conflict",
  ]);
  for (const other of [
    { ...author, userId: "other" },
    { ...author, localVaultId: testId("other") },
  ]) {
    expect((await f.commitV3(other, { mutations: [file] })).results).toMatchObject([
      { code: "invalid_upload" },
    ]);
  }
  f.clock.advanceTo(f.stores.uploads.read(f.plan.transferId)!.expiresAt);
  expect((await f.commit(file)).results).toMatchObject([{ code: "upload_expired" }]);
  expect(f.snapshot()).toEqual(before);
});

it("scopes receipts by device and user and checks access again after hashing", async () => {
  const f = await fixture();
  const file = await f.seal();
  await f.commit(file);
  const before = f.snapshot();
  const request = { mutations: [file] };
  const swapped = await f.commitV3({ ...author, userId: "other" }, request);
  expect(swapped.results).toMatchObject([{ code: "mutation_conflict" }]);
  const device = { ...author, localVaultId: testId("other") };
  expect((await f.commitV3(device, request)).results).toMatchObject([{ code: "stale_revision" }]);
  await expect(f.commitV3({ ...author, vaultId: testId("other") }, request)).rejects.toThrow(
    "vault_mismatch",
  );
  const pending = f.commitV3({ ...author, authExpiresAt: 200 }, request);
  f.clock.advanceTo(200);
  await expect(pending).rejects.toThrow("invalid_token");
  const paused = f.commit(file);
  f.sqlite.cursorStore.pauseSync(200, "pause");
  await expect(paused).rejects.toMatchObject({ code: "sync_paused" });
  f.sqlite.cursorStore.clearSyncPause();
  expect(f.snapshot()).toEqual(before);
});

it("snapshots nested references and sealed metadata before yielding to hashing", async () => {
  const f = await fixture();
  const original = await f.seal();
  const copy = { ...original, contentRef: { ...original.contentRef! } };
  const pending = f.commit(copy);
  copy.contentRef.rootId = testId("other");
  copy.encryptedMetadata = envelope("changed");
  expect((await pending).results).toMatchObject([{ status: "accepted" }]);
  expect((await f.commit(original)).results).toMatchObject([{ status: "accepted" }]);
  expect((await f.commit(copy)).results).toMatchObject([{ code: "mutation_conflict" }]);
});

it("expires receipts at equality even when cleanup has not run and never replays by lastMutationId", async () => {
  const f = await fixture();
  const file = await f.seal();
  await f.commit(file);
  const expiry = f.clock.now() + RECEIPT_TTL_MS;
  f.clock.advanceTo(expiry - 1);
  expect((await f.commit(file)).results).toMatchObject([{ status: "accepted" }]);
  f.clock.advanceTo(expiry);
  expect((await f.commit(file)).results).toMatchObject([{ code: "stale_revision" }]);
  expect(f.snapshot().receipts).toHaveLength(1);
  const rename = {
    ...file,
    transferId: undefined,
    baseRevision: 1,
    encryptedMetadata: envelope("renamed"),
  };
  expect((await f.commit(rename)).results).toMatchObject([{ status: "accepted", revision: 2 }]);
  expect(f.snapshot().receipts).toMatchObject([
    { expiresAt: expiry + RECEIPT_TTL_MS, uploadRequestHash: null },
  ]);
});

it("wakes once for nearby receipt expiries, preserving exact replay cutoffs and the next window", async () => {
  const f = await fixture();
  const window = 5 * 60_000;
  const cutoff = RECEIPT_TTL_MS + window;
  const files: V3Mutation[] = [];
  for (const at of [100, window - 1, window, window + 60_000]) {
    f.clock.advanceTo(at);
    const file = await f.seal({ ...uploadPlan(String(at)), entryId: testId("entry-" + at) });
    expect((await f.commit(file)).results[0].status).toBe("accepted");
    files.push(file);
  }
  // Finish committed transfers and any outstanding I/O timers first.
  f.clock.advanceTo(2 * window);
  await f.engine.maintenance.run();
  expect(f.alarm.getAlarm()).toBe(cutoff);
  f.clock.advanceTo(cutoff - 1);
  const replay = (index: number) =>
    f.stores.receipts.read(author.localVaultId, files[index].mutationId, f.clock.now());
  expect(replay(1)).toBeNull();
  expect(replay(2)?.expiresAt).toBe(cutoff);
  expect(f.snapshot().receipts).toHaveLength(4);
  f.clock.advanceTo(cutoff);
  await f.engine.maintenance.run();
  expect(f.snapshot().receipts).toMatchObject([{ mutationId: files[3].mutationId }]);
  expect(f.alarm.getAlarm()).toBe(cutoff + window);
  expect(f.usage()).toBe(4 * 64);
});

it("preserves an earlier history expiry when batching a metadata edit's receipt", async () => {
  const f = await fixture();
  const file = await f.seal();
  await f.commit(file);
  f.clock.advanceTo(60_000);
  await f.engine.maintenance.run();
  const edit = { ...file, mutationId: testId("edit"), transferId: undefined, baseRevision: 1 };
  await f.commit(edit);
  const expiry = f.clock.now() + RECEIPT_TTL_MS;
  f.clock.advanceTo(700_000);
  await f.engine.maintenance.run();
  expect(f.alarm.getAlarm()).toBe(expiry);
  f.clock.advanceTo(expiry);
  await f.engine.maintenance.run();
  expect(f.snapshot().versions).toEqual([]);
  expect(f.snapshot().receipts).toEqual([]);
});

it("recovers a lost commit response on a freshly reopened SQLite connection", async () => {
  const f = await fixture();
  const file = await f.seal();
  const result = await f.commit(file);
  await f.engine.blobs.runGc();
  await f.engine.stopMaintenance();
  const path = f.sqlite.sqlite.filename;
  f.sqlite.sqlite.close(true);
  const db = openExclusiveSqliteConnection(path);
  try {
    const { commitV3, stores } = restoredSessions(
      new SqliteCoordinatorStorageHandle(db),
      f.clock.now,
    );
    const replay = await commitV3(author, { mutations: [file] });
    expect(replay).toEqual({ ...result, broadcastCursor: null });
    expect(stores.uploads.read(f.plan.transferId)).toBeNull();
    expect(stores.state.currentCursor()).toBe(1);
    expect(stores.state.readStorageUsedBytes()).toBe(64);
  } finally {
    db.close(true);
  }
});

it("checks the stored owner, kind, state and pending I/O even with a sealed lease", async () => {
  const f = await fixture();
  const mutation = await f.seal();
  const { db } = f.sqlite.handle;
  const [original] = f.snapshot().blobs;
  for (const change of [
    { ownerEntryId: testId("another-entry") },
    { kind: "manifest" as const },
    { ioUntil: 99 },
    { state: "pending_delete", deleteAfter: 10_000 },
    { state: "deleting", deleteAfter: 99 },
  ]) {
    db.update(blobs).set(change).run();
    const before = f.snapshot();
    expect((await f.commit(mutation)).results).toMatchObject([{ code: "invalid_reference" }]);
    expect(f.snapshot()).toEqual(before);
    db.update(blobs).set(original).run();
  }
  expect((await f.commit(mutation)).results).toMatchObject([{ status: "accepted" }]);
});

it("rejects a sealed upload rebased onto a newer edit and an upload cancelled before publication", async () => {
  const f = await fixture();
  const first = await f.seal();
  const winner = await f.seal(uploadPlan("winner"));
  await f.commit(winner);
  expect((await f.commit({ ...first, baseRevision: 1 })).results).toMatchObject([
    { code: "invalid_upload" },
  ]);
  const cancelled = await f.seal({ ...uploadPlan("cancelled"), baseRevision: 1 });
  await f.uploads.cancel(author, cancelled.transferId!);
  expect((await f.commit(cancelled)).results).toMatchObject([{ status: "rejected" }]);
  expect(f.stores.state.currentCursor()).toBe(1);
  expect(f.snapshot().receipts).toHaveLength(1);
});

it("rechecks access for publication queued behind quota cleanup", async () => {
  const runtime = createTestRuntime();
  const { engine, sqlite, holdNextDeletion } = await createTestEngine({
    runtime,
    readAccess: async () => ({
      suspended: false,
      grants: [{ userId: author.userId, accessVersion: 2 }],
    }),
  });
  await engine.vault.applyPolicy(author.vaultId, {
    storageLimitBytes: 128,
    versionHistoryRetentionDays: 1,
  });
  const file = await sealUpload(engine.uploads, author, uploadPlan("pending"));
  const discarded = uploadPlan("discarded");
  await engine.uploads.begin(author, discarded);
  await engine.uploads.cancel(author, discarded.transferId);
  const hold = holdNextDeletion();
  const reserve = engine.uploads.begin(author, uploadPlan("queued"));
  await hold.started;
  const commit = engine.entries.commitV3(author, { mutations: [file] });
  try {
    await engine.access.refreshSharing(author.vaultId);
  } finally {
    hold.release();
  }
  for (const result of await Promise.allSettled([reserve, commit])) {
    expect(result).toMatchObject({ status: "rejected", reason: { code: "vault_access_denied" } });
  }
  expect(sqlite.cursorStore.currentCursor()).toBe(0);
  expect(sqlite.unitOfWork.stores.uploads.read(file.transferId!)?.phase).toBe("sealed");
  expect(
    sqlite.unitOfWork.stores.receipts.read(author.localVaultId, file.mutationId, runtime.now()),
  ).toBeNull();
});

it("restores a lost maintenance alarm on replay and expires the receipt without retiring the current root", async () => {
  const f = await fixture();
  const file = await f.seal();
  f.alarm.deleteAlarm();
  f.alarm.setAlarm.mockImplementation(() => {
    throw new Error("alarm failed");
  });
  const response = await f.commit(file);
  expect(response.broadcastCursor).toBe(1);
  expect(f.alarm.getAlarm()).toBeNull();
  f.alarm.setAlarm.mockReset();
  expect((await f.commit(file)).broadcastCursor).toBeNull();
  expect(f.alarm.getAlarm()).not.toBeNull();
  f.clock.advanceTo(f.clock.now() + RECEIPT_TTL_MS);
  await f.engine.maintenance.run();
  expect(f.snapshot().receipts).toEqual([]);
  expect(f.snapshot().transfers).toEqual([]);
  expect(f.usage()).toBe(64);
  expect(f.stores.blobs.readBlob(file.contentRef!.rootId)?.state).toBe("live");
});
