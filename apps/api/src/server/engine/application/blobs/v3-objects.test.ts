import { afterEach, expect, it, vi } from "vitest";
import {
  openExclusiveSqliteConnection,
  SqliteCoordinatorStorageHandle,
} from "../../../../deploy/runtimes/bun/storage-handle";
import { createBlobDeletion } from "./deletion";
import { BlobOperationLocks } from "./operation-locks";
import { testId } from "../../../../../test/helpers/uuid";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { createGcFixture, author } from "../../../../../test/helpers/vault-engine";
import { objectFixture, block, page } from "../../../../../test/helpers/v3-objects";
import { blobs, objectMembers, transfers } from "../../../db/do";
import { eq } from "drizzle-orm";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";
import { V3_UPLOAD_IDLE_MS } from "../../domain/blobs/v3-objects";
import { blobObjectKey } from "../../../platform/blob/object-key";
import { claimForDeletion, settleDeletion } from "./accounting";
import { releaseRootPin, releaseUnconfirmedWrite } from "./v3-objects";
import { purgeEntryHistory, replaceBlobReference } from "./lifecycle";

afterEach(closeAllTestSqliteCoordinators);

const m = testId("manifest");
const n = testId("next");
const p = testId("page");
const q = testId("other-page");
const b = testId("block");
const grace = V3_DELETE_GRACE_MS;

async function fixture() {
  const f = await createGcFixture();
  const { handle } = f.sqlite;
  const { start, read, work } = objectFixture(handle, f.clock);
  const advance = async (by: number) => {
    f.clock.advanceTo(f.clock.now() + by);
    return f.engine.blobs.runGc();
  };
  function sharedPage() {
    const first = start(m, "page", 1);
    first.attach(m, [page(p)]);
    first.attach(p, [block(b)]);
    first.confirm(b);
    first.confirm(p);
    first.confirm(m);
    return first;
  }
  return { ...f, ...f.sqlite, db: handle.db, start, read, work, advance, sharedPage };
}

it("extends upload expiry on declarations and first confirmations, but not on retries", async () => {
  const { start, clock, advance, work, read, blobStorage } = await fixture();
  const day = 24 * 60 * 60 * 1000;
  const initial = clock.now() + day;
  const upload = start(m, "block", 1);
  clock.advanceTo(initial - 1);
  upload.attach(m, [block(b)]);
  const afterDeclaration = clock.now() + day;
  expect(await advance(1)).toBe(afterDeclaration);

  clock.advanceTo(afterDeclaration - 1);
  expect(upload.confirm(b)).toBe(true);
  const afterConfirmation = clock.now() + day;
  expect(await advance(1)).toBe(afterConfirmation);
  expect(upload.confirm(b)).toBe(false);
  expect(work.stores.gc.nextDeadline(clock.now())).toBe(afterConfirmation);
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();

  clock.advanceTo(afterConfirmation);
  expect(() => upload.confirm(m)).toThrow("upload_not_open");
  await advance(0);
  expect(read(m)).toBeNull();
  expect(read(b)?.state).toBe("pending_delete");
});

it("keeps a shared page intact through parent expiry and revives its whole subtree in grace", async () => {
  const { sharedPage, start, read, advance, usage, clock, blobStorage, vaultId, db } =
    await fixture();
  const first = sharedPage();
  const generation = read(p)!.storageGeneration;
  const second = start(n, "page", 1);
  second.attach(n, [page(p, "reuse")]);
  second.confirm(n);
  expect(usage()).toBe(4 * 64);
  first.close();
  await advance(grace);
  expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([
    `${vaultId}/v3/manifests/${m}/${first.rootGeneration}`,
  ]);
  expect(read(p)).toMatchObject({
    state: "live",
    deleteAfter: null,
    storageGeneration: generation,
  });
  expect(usage()).toBe(3 * 64);
  second.close();
  await advance(grace);
  expect(read(p)).toMatchObject({ state: "pending_delete", deleteAfter: clock.now() + grace });
  expect(read(b)?.state).toBe("live");
  const third = start(m, "page", 1);
  third.attach(m, [page(p, "reuse")]);
  expect(read(p)).toMatchObject({
    state: "live",
    deleteAfter: null,
    storageGeneration: generation,
  });
  expect(db.select().from(objectMembers).all()).toHaveLength(2);
  third.close();
  await advance(0); // Unconfirmed manifest can be claimed immediately.
  await advance(grace);
  expect(read(p)).toBeNull();
  expect(read(b)).toMatchObject({ state: "pending_delete", deleteAfter: clock.now() + grace });
  await advance(grace);
  expect(usage()).toBe(0);
  expect(db.select().from(blobs).all()).toEqual([]);
});

it("skips unchanged transfer counters on block reuse but still extends an older deadline", async () => {
  const { start, clock, handle, work } = await fixture();
  const upload = start(m, "page", 2);
  upload.attach(m, [page(p, 2), page(q, 2)]);
  const ids = [b, testId("shared-second")].sort();
  upload.attach(
    p,
    ids.map((id) => block(id)),
  );
  handle.exec(`CREATE TRIGGER reject_noop BEFORE UPDATE ON transfers
		WHEN OLD.declared_members = NEW.declared_members AND OLD.missing_count = NEW.missing_count
			AND OLD.phase = NEW.phase AND OLD.expires_at = NEW.expires_at
		BEGIN SELECT RAISE(ABORT, 'redundant transfer update'); END`);
  upload.attach(q, [block(ids[0], "reuse")]);
  clock.advanceTo(clock.now() + 1);
  upload.attach(q, [block(ids[1], "reuse")], 1);
  expect(work.stores.uploads.read(upload.transferId)).toMatchObject({
    declaredMembers: 2,
    missingCount: 5,
    expiresAt: clock.now() + V3_UPLOAD_IDLE_MS,
  });
});

it("charges a staged block once across two pages, freezes confirmed pages and fences other uploads", async () => {
  const { start, usage, db, read } = await fixture();
  const first = start(m, "page", 2);
  first.attach(m, [page(p), page(q)]);
  first.attach(p, [block(b)]);
  first.attach(q, [block(b, "reuse")]);
  const progress = () =>
    db.select().from(transfers).where(eq(transfers.transferId, first.transferId)).get();
  expect(progress()).toMatchObject({ declaredMembers: 2, missingCount: 4 });
  expect(usage()).toBe(4 * 64);
  const other = start(n, "block", 1);
  expect(() => other.attach(n, [block(b, "reuse")])).toThrow("object_not_confirmed");
  expect(() => first.confirm(p)).toThrow("page_incomplete");
  expect(() => first.confirm(b, crypto.randomUUID())).toThrow("invalid_object");
  expect(first.confirm(b)).toBe(true);
  expect(first.confirm(b)).toBe(false);
  first.confirm(p);
  expect(() => first.attach(p, [block(testId("extra"))])).toThrow("object_not_staged");
  first.confirm(q);
  first.confirm(m);
  expect(progress()).toMatchObject({ declaredMembers: 2, missingCount: 0 });
  expect(read(b)).toMatchObject({ state: "live", stagedRootGeneration: null });
  expect(usage()).toBe(5 * 64);
});

it("rolls back all declarations, revivals and charges if quota or ownership validation fails", async () => {
  const { start, usage, limit, read, db, sharedPage, advance, clock } = await fixture();
  const first = sharedPage();
  first.close();
  await advance(grace);
  const other = start(m, "page", 1, { entryId: testId("different") });
  expect(() => other.attach(m, [page(p, "reuse")])).toThrow("object_reuse_mismatch");
  const next = start(n, "page", 2);
  await limit(4 * 64);
  expect(() => next.attach(n, [page(p, "reuse"), page(q)])).toThrow("quota_exceeded");
  expect(usage()).toBe(4 * 64);
  expect(read(q)).toBeNull();
  expect(read(p)?.state).toBe("pending_delete");
  expect(db.select().from(objectMembers).all()).toHaveLength(1);
  clock.advanceTo(clock.now() + grace);
  expect(() => next.attach(n, [page(p, "reuse")])).toThrow("object_retired");
});

it.each(["extra staged block", "foreign block"] as const)(
  "rejects a page with an inconsistent edge set (%s)",
  async (defect) => {
    const { start, db, read } = await fixture();
    const upload = start(m, "page", 1);
    upload.attach(m, [page(p)]);
    const other = start(n, null, 0, { entryId: testId("other-entry") });
    if (defect === "extra staged block") {
      upload.attach(p, [block(b)]);
      upload.confirm(b);
    } else {
      other.confirm(n);
    }
    // Simulate inconsistent persisted membership that the declaration API rejects.
    db.insert(objectMembers)
      .values({ parentId: p, childId: n, declarationBatch: 0, createdHere: false })
      .run();
    expect(() => upload.confirm(p)).toThrow("page_incomplete");
    expect(read(p)?.state).toBe("staged");
  },
);

it("bounds detachment across parents and resumes a partially declared subtree without recursion", async () => {
  const { start, advance, read, db, usage, blobStorage } = await fixture();
  const ids = Array.from({ length: 105 }, () => crypto.randomUUID()).sort();
  const first = start(m, "page", 106);
  first.attach(
    m,
    ids.map((id) => page(id, 105)),
  );
  const last = ids.at(-1)!;
  first.attach(
    last,
    ids.map((id) => block(testId(id))),
  );
  first.close();
  await advance(0);
  expect(read(m)?.state).toBe("deleting");
  expect(db.select().from(objectMembers).all()).toHaveLength(110);
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  expect(usage()).toBe(211 * 64);
  for (let i = 0; i < 7; i++) {
    const before = db.select().from(objectMembers).all().length;
    await advance(1);
    expect(before - db.select().from(objectMembers).all().length).toBeLessThanOrEqual(100);
  }
  expect(usage()).toBe(0);
  expect(db.select().from(blobs).all()).toEqual([]);
});

it("accepts a full 256-member batch and rejects an overrun without charging it", async () => {
  const { start, db, usage, read } = await fixture();
  const upload = start(m, "page", 257);
  const children = Array.from({ length: 257 }, (_, i) => testId(`page-${i}`))
    .sort()
    .map((id) => page(id));
  expect(() => upload.attach(m, children)).toThrow("invalid_object");
  expect(usage()).toBe(64);
  expect(db.select().from(objectMembers).all()).toEqual([]);
  upload.attach(m, children.slice(0, 256));
  expect(() => upload.attach(m, [children[256], page(q)], 1)).toThrow("invalid_object");
  expect(read(q)).toBeNull();
  expect(usage()).toBe(257 * 64);
  upload.attach(m, children.slice(256), 1);
  expect(db.select().from(transfers).get()).toMatchObject({
    declaredMembers: 257,
    missingCount: 258,
  });
  expect(usage()).toBe(258 * 64);
});

it("revives reused blocks across ID batches and charges only new children", async () => {
  const { start, usage, read, advance, work } = await fixture();
  const ids = Array.from({ length: 95 }, (_, i) => testId(`shared-${i}`)).sort();
  const first = start(m, "block", ids.length);
  first.attach(
    m,
    ids.map((id) => block(id)),
  );
  for (const id of ids) first.confirm(id);
  first.close();
  await advance(0);
  expect(read(ids[90])?.state).toBe("pending_delete");
  const next = start(n, "block", ids.length + 1);
  const before = usage();
  const children = [...ids, b].sort().map((id) => block(id, id === b ? "new" : "reuse"));
  next.attach(n, children);
  expect(usage()).toBe(before + 64);
  const members = work.stores.objects.batch(n, 0);
  expect(
    members.filter((row) => !row.createdHere && row.state === "live").map((row) => row.blobId),
  ).toEqual(ids);
  expect(read(b)?.state).toBe("staged");
  expect(work.stores.uploads.read(next.transferId)).toMatchObject({
    declaredMembers: 96,
    missingCount: 2,
  });
});

it("rejects mixed and nested declarations, frozen parents and an incomplete manifest", async () => {
  const { start, db, usage, clock } = await fixture();
  const upload = start(m, "page", 2);
  expect(() => upload.attach(m, [page(p), block(b)])).toThrow("invalid_object");
  expect(() => upload.attach(m, [page(m)])).toThrow("invalid_object");
  expect(() => upload.attach(m, [])).toThrow("invalid_object");
  expect(() => upload.attach(m, [page(p)], -1)).toThrow("invalid_object");
  upload.attach(m, [page(p)]);
  expect(() => upload.attach(p, [page(q)])).toThrow("invalid_object");
  db.update(blobs).set({ ioUntil: 200 }).where(eq(blobs.blobId, p)).run();
  expect(() => upload.attach(p, [block(b)])).toThrow("invalid_object");
  db.update(blobs).set({ ioUntil: null }).where(eq(blobs.blobId, p)).run();
  upload.attach(p, [block(b)]);
  upload.confirm(b);
  upload.confirm(p);
  expect(() => upload.confirm(m)).toThrow("manifest_incomplete");
  clock.advanceTo(clock.now() + V3_UPLOAD_IDLE_MS);
  expect(() => upload.attach(m, [page(q)], 1)).toThrow("upload_not_open");
  expect(() => upload.confirm(m)).toThrow("upload_not_open");
  expect(db.select().from(transfers).get()).toMatchObject({ declaredMembers: 1, missingCount: 1 });
  expect(usage()).toBe(3 * 64);
});

it("keeps a block reused as a direct root while its old page is being deleted", async () => {
  const { start, read, sharedPage, advance, usage, clock, holdNextDeletion, db } = await fixture();
  sharedPage().close();
  await advance(grace);
  const deletion = holdNextDeletion();
  const pending = advance(grace);
  await deletion.started;
  try {
    expect(read(p)?.state).toBe("deleting");
    expect(read(b)?.state).toBe("pending_delete");
    const expiresAt = clock.now() + 2 * grace;
    const next = start(n, "page", 1, { expiresAt });
    expect(() => next.attach(n, [page(p, "reuse")])).toThrow("object_retired");
    next.close();
    start(b, null, 0, { reuse: true, expiresAt });
    expect(usage()).toBe(3 * 64);
  } finally {
    deletion.release();
    await pending;
  }
  await advance(grace);
  expect(read(p)).toBeNull();
  expect(read(b)).toMatchObject({ state: "live", deleteAfter: null });
  expect(db.select().from(objectMembers).all()).toEqual([]);
  expect(usage()).toBe(64);
  await advance(grace);
  await advance(grace);
  expect(usage()).toBe(0);
});

it("fences delayed success and duplicate settlement by physical generation", async () => {
  const { start, work, usage, vaultId, read, clock } = await fixture();
  const claim = () =>
    work.run((stores) =>
      claimForDeletion(
        stores,
        [b],
        (id, physical) => blobObjectKey(vaultId, id, physical),
        clock.now(),
      ),
    );
  const settle = (claims: ReturnType<typeof claim>) =>
    work.run((stores) => settleDeletion(stores, claims));
  const original = start(b, null, 0);
  original.close();
  const stale = claim();
  expect(stale[0].generation).toBe(original.rootGeneration);
  expect(settle(stale)).toHaveLength(1);
  const replacement = start(b, null, 0);
  replacement.close();
  const next = claim();
  expect(stale[0].storageKey).not.toBe(next[0].storageKey);
  expect(settle(stale)).toEqual([]);
  expect(read(b)?.storageGeneration).toBe(replacement.rootGeneration);
  expect(usage()).toBe(64);
  expect(settle([...next, ...next])).toHaveLength(1);
  expect(usage()).toBe(0);
});

it.each(["release", "detach"])(
  "protects a direct block and its incoming edge independently (%s first)",
  async (order) => {
    const { start, work, read, advance, clock, usage } = await fixture();
    const direct = start(b, null, 0);
    direct.confirm(b);
    const parent = start(m, "block", 1);
    parent.attach(m, [block(b, "reuse")]);
    const entryId = testId("entry");
    const upsert = (blobId: string | null) =>
      work.run((stores) => {
        stores.entries.upsertEntry({
          entryId,
          revision: 1,
          blobId,
          encryptedMetadata: "encrypted",
          deleted: !blobId,
          updatedSeq: 1,
          updatedAt: clock.now(),
          updatedByUserId: author.userId,
          updatedByLocalVaultId: author.localVaultId,
          lastMutationId: crypto.randomUUID(),
        });
        replaceBlobReference(stores, blobId ? null : b, null, clock.now());
      });
    upsert(b);
    direct.close();
    if (order === "release") {
      upsert(null);
      expect(read(b)?.state).toBe("live");
    }
    parent.close();
    await advance(0);
    if (order === "detach") {
      expect(read(b)?.state).toBe("live");
      upsert(null);
    }
    expect(read(b)).toMatchObject({ state: "pending_delete", deleteAfter: clock.now() + grace });
    const reused = start(b, null, 0, { reuse: true });
    expect(reused.rootGeneration).toBe(direct.rootGeneration);
    expect(read(b)).toMatchObject({ state: "live", deleteAfter: null });
    expect(usage()).toBe(64);
    reused.close();
    await advance(grace);
    expect(usage()).toBe(0);
  },
);

it.each(["purge", "expiry"])("retains the root while leases overlap history %s", async (mode) => {
  const { read, sharedPage, work, advance, db, clock, usage } = await fixture();
  const first = sharedPage();
  const entryId = testId("entry");
  work.stores.versions.insertEntryVersion({
    versionId: testId("version"),
    entryId,
    sourceRevision: 1,
    opType: "upsert",
    blobId: m,
    encryptedMetadata: "encrypted",
    reason: "auto",
    bucketStartMs: 1,
    createdAt: clock.now(),
    expiresAt: 200,
    createdByUserId: author.userId,
    createdByLocalVaultId: author.localVaultId,
  });
  first.close();
  expect(read(m)?.state).toBe("live");
  for (const expiresAt of [210, 250]) {
    db.insert(transfers)
      .values({
        transferId: crypto.randomUUID(),
        direction: "read",
        phase: "open",
        rootId: m,
        entryId,
        userId: author.userId,
        localVaultId: author.localVaultId,
        expiresAt,
      })
      .run();
  }
  if (mode === "purge") work.run((stores) => purgeEntryHistory(stores, entryId, clock.now()));
  expect(await advance(110)).toBe(250);
  expect(read(m)?.state).toBe("live");
  expect(usage()).toBe(192);
  await advance(40);
  expect(read(m)).toMatchObject({ state: "pending_delete", deleteAfter: 250 + grace });
  await advance(grace);
  expect(usage()).toBe(128);
});

it("retires the last history root exactly once even without a transfer", async () => {
  const { start, work, clock, advance, read } = await fixture();
  const direct = start(b, null, 0);
  direct.confirm(b);
  work.stores.versions.insertEntryVersion({
    versionId: testId("version"),
    entryId: testId("entry"),
    sourceRevision: 1,
    opType: "upsert",
    blobId: b,
    encryptedMetadata: "encrypted",
    reason: "auto",
    bucketStartMs: 1,
    createdAt: clock.now(),
    expiresAt: 200,
    createdByUserId: author.userId,
    createdByLocalVaultId: author.localVaultId,
  });
  direct.close();
  await advance(0);
  expect(await advance(100)).toBe(200 + grace);
  work.run((stores) => stores.blobReferences.retireUnpinned([b], 201));
  expect(read(b)).toMatchObject({ state: "pending_delete", deleteAfter: 200 + grace });
});

it("excludes v3 reservations from v2 reads, staging and repair, including unresolved writes after expiry", async () => {
  const { start, read, advance, engine, usage, db, vaultId, work, clock } = await fixture();
  const upload = start(b, null, 0);
  await expect(engine.blobs.canRead(vaultId, b)).resolves.toBe(false);
  await expect(engine.blobs.stage("token", vaultId, b, 64)).rejects.toMatchObject({
    code: "blob_already_live",
  });
  db.update(blobs).set({ ioUntil: 110 }).where(eq(blobs.blobId, b)).run();
  expect(() => upload.confirm(b)).toThrow("invalid_object");
  await advance(V3_UPLOAD_IDLE_MS);
  await engine.vault.repair(vaultId);
  expect(read(b)).toMatchObject({ state: "staged", ioUntil: 110 });
  expect(usage()).toBe(64);
  const resolve = (until: number) =>
    work.run((stores) =>
      releaseUnconfirmedWrite(stores, b, upload.rootGeneration, until, clock.now()),
    );
  expect(resolve(109)).toBe(false);
  expect(read(b)?.ioUntil).toBe(110);
  expect(resolve(110)).toBe(true);
  expect(resolve(110)).toBe(false);
  await advance(0);
  expect(usage()).toBe(0);
});

it("refuses reuse after the irreversible claim and only settles confirmed keys of a mixed batch", async () => {
  const { start, usage, read, clock, advance, blobStorage, vaultId, upload } = await fixture();
  const first = start(b, null, 0);
  first.confirm(b);
  first.close();
  await upload(testId("legacy"), 7);
  const key = `${vaultId}/v3/blocks/${b}/${first.rootGeneration}`;
  blobStorage.deleteMany.mockImplementationOnce(async (keys) => {
    expect(keys).toContain(key);
    expect(read(b)?.state).toBe("deleting");
    expect(() => start(b, null, 0, { reuse: true, expiresAt: clock.now() + 1 })).toThrow(
      "object_retired",
    );
    return { failedKeys: [key] };
  });
  await expect(advance(grace)).rejects.toThrow("blob_object_batch_delete_failed");
  expect(usage()).toBe(64);
  await advance(30_000);
  expect(blobStorage.deleteMany).toHaveBeenLastCalledWith([key]);
  expect(usage()).toBe(0);
});

it("does not grant v2 access or collect a due legacy key solely because a reader still holds it", async () => {
  const { engine, db, upload, advance, usage, vaultId } = await fixture();
  await upload(b, 5);
  db.update(blobs).set({ state: "pending_delete", deleteAfter: 101 }).run();
  db.insert(transfers)
    .values({
      transferId: crypto.randomUUID(),
      direction: "read",
      phase: "open",
      rootId: b,
      entryId: testId("entry"),
      userId: author.userId,
      localVaultId: author.localVaultId,
      expiresAt: 300,
    })
    .run();
  expect(await advance(10)).toBe(300);
  expect(await engine.blobs.canRead(vaultId, b)).toBe(false);
  expect(usage()).toBe(5);
  await advance(190);
  expect(usage()).toBe(0);
});

it("rechecks a due legacy key when the last overlapping reader closes early", async () => {
  const { db, upload, work, clock, advance, usage, blobStorage } = await fixture();
  await upload(b, 5);
  db.update(blobs).set({ state: "pending_delete", deleteAfter: 101 }).run();
  const readers = [testId("reader-1"), testId("reader-2")];
  for (const transferId of readers) {
    db.insert(transfers)
      .values({
        transferId,
        direction: "read",
        phase: "open",
        rootId: b,
        expiresAt: 500,
        entryId: testId("entry"),
        userId: author.userId,
        localVaultId: author.localVaultId,
      })
      .run();
  }
  const close = (id: string) =>
    work.run((stores) => releaseRootPin(stores, id, clock.now(), "read"));
  expect(await advance(10)).toBe(500);
  expect(close(readers[0])).toBe(true);
  expect(close(readers[0])).toBe(false);
  expect(await advance(1)).toBe(500);
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  expect(close(readers[1])).toBe(true);
  expect(await advance(1)).toBeNull();
  expect(usage()).toBe(0);
});

it("recovers a claim from a reopened file with no in-memory state", async () => {
  const { start, work, clock, vaultId, sqlite, blobStorage } = await fixture();
  const first = start(m, "block", 101);
  const ids = Array.from({ length: 101 }, () => crypto.randomUUID()).sort();
  first.attach(
    m,
    ids.map((id) => block(id)),
  );
  first.close();
  const claims = work.run((stores) =>
    claimForDeletion(
      stores,
      [m],
      (id, physical) => blobObjectKey(vaultId, id, physical),
      clock.now(),
    ),
  );
  expect(claims).toEqual([]);
  const file = sqlite.filename;
  sqlite.close(true);
  const connection = openExclusiveSqliteConnection(file);
  try {
    const handle = new SqliteCoordinatorStorageHandle(connection);
    const restored = objectFixture(handle, clock);
    expect(restored.read(m)?.state).toBe("deleting");
    expect(handle.db.select().from(objectMembers).all()).toHaveLength(1);
    const deletion = createBlobDeletion({
      unitOfWork: restored.work,
      blobLocks: new BlobOperationLocks(),
      blobStorage,
      objectKeyBuilder: { blobObjectKey },
    });
    for (let i = 1; i <= 3; i++)
      await deletion.collectBatch(vaultId, clock.now() + i, clock.now() + i);
    expect(restored.work.stores.state.readStorageUsedBytes()).toBe(0);
    expect(restored.read(m)).toBeNull();
    expect(connection.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    connection.close(true);
  }
});

it("does not reissue a scheduled failed delete before its persisted retry deadline", async () => {
  const { start, engine, clock, usage, read, blobStorage } = await fixture();
  const root = start(b, null, 0);
  root.close();
  blobStorage.deleteMany
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [now, retry] of [
      [30_100, 60_100],
      [60_100, 120_100],
    ]) {
      clock.advanceTo(now);
      await engine.maintenance.run();
      expect(read(b)).toMatchObject({ state: "deleting", deleteAfter: retry });
      expect(usage()).toBe(64);
    }
    clock.advanceTo(120_099);
    await engine.maintenance.run();
    expect(blobStorage.deleteMany).toHaveBeenCalledTimes(2);
    clock.advanceTo(120_100);
    await engine.maintenance.run();
    expect(usage()).toBe(0);
  } finally {
    log.mockRestore();
  }
});
