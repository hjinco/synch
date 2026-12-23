import { Buffer } from "node:buffer";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { testId } from "../../../../../test/helpers/uuid";
import { block, objectFixture, page } from "../../../../../test/helpers/v3-objects";
import { createGcFixture } from "../../../../../test/helpers/vault-engine";
import { blobs, coordinatorState, maintenanceJobs, objectMembers, transfers } from "../../../db/do";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";
import { V3_UPLOAD_IDLE_MS } from "../../domain/blobs/v3-objects";
import { confirmObject, releaseUnconfirmedWrite } from "./v3-objects";

afterEach(closeAllTestSqliteCoordinators);

const rootId = testId("root");
const blockId = testId("block");
const pageId = testId("page");

async function fixture() {
  const f = await createGcFixture();
  const { handle, sqlite } = f.sqlite;
  const { db } = handle;
  const snapshot = () => ({
    blobs: db.select().from(blobs).all(),
    edges: db.select().from(objectMembers).all(),
    transfers: db.select().from(transfers).all(),
    jobs: db.select().from(maintenanceJobs).all(),
    state: db.select().from(coordinatorState).get(),
  });
  function failBefore(event: string) {
    sqlite.exec(`CREATE TEMP TRIGGER fail_write BEFORE ${event}
			BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`);
    return () => sqlite.exec("DROP TRIGGER fail_write");
  }
  return { ...f, ...objectFixture(handle, f.clock), db, snapshot, failBefore };
}

it("rolls back the root, counters, usage epoch and session when scheduling fails", async () => {
  const { start, snapshot, failBefore, usage } = await fixture();
  const retry = () => start(rootId, null, 0);
  const before = snapshot();
  const recover = failBefore("INSERT ON maintenance_jobs");
  expect(retry).toThrow("injected write failure");
  expect(snapshot()).toEqual(before);
  recover();
  const upload = retry();
  expect(usage()).toBe(64);
  expect(snapshot().state?.usageEpoch).toBe(before.state!.usageEpoch + 1);
  expect(snapshot().transfers).toMatchObject([{ transferId: upload.transferId, missingCount: 1 }]);
});

it("rolls back both a revival and a fresh allocation when the counter update fails", async () => {
  const { start, snapshot, read, failBefore, usage } = await fixture();
  const direct = start(blockId, null, 0);
  direct.confirm(blockId);
  direct.close();
  const upload = start(rootId, "block", 2);
  const attach = () => upload.attach(rootId, [block(blockId, "reuse"), block(testId("new"))]);
  const before = snapshot();
  const recover = failBefore("UPDATE OF missing_count ON transfers");
  expect(attach).toThrow("injected write failure");
  expect(snapshot()).toEqual(before);
  expect(read(blockId)?.state).toBe("pending_delete");
  recover();
  attach();
  expect(read(blockId)?.state).toBe("live");
  expect(usage()).toBe(3 * 64);
  expect(snapshot().edges).toHaveLength(2);
  expect(snapshot().state?.usageEpoch).toBe(before.state!.usageEpoch + 1);
});

it("commits the checksum, live state and direct seal together, exactly once", async () => {
  const { start, snapshot, failBefore, usage } = await fixture();
  const upload = start(blockId, null, 0);
  const before = snapshot();
  const recover = failBefore("UPDATE OF phase ON transfers");
  expect(() => upload.confirm(blockId)).toThrow("injected write failure");
  expect(snapshot()).toEqual(before);
  recover();
  expect(upload.confirm(blockId)).toBe(true);
  const sealed = snapshot();
  expect(sealed.transfers).toMatchObject([{ phase: "sealed", missingCount: 0 }]);
  expect(sealed.blobs[0].cipherSha256).toHaveLength(32);
  expect(upload.confirm(blockId)).toBe(false);
  expect(snapshot()).toEqual(sealed);
  expect(usage()).toBe(64);
});

it("rolls back transfer expiry, the GC claim and every detached edge before storage I/O", async () => {
  const { start, clock, engine, snapshot, failBefore, blobStorage, read, usage } = await fixture();
  const upload = start(rootId, "page", 1);
  upload.attach(rootId, [page(pageId)]);
  upload.attach(pageId, [block(blockId)]);
  upload.confirm(blockId);
  upload.confirm(pageId);
  clock.advanceTo(clock.now() + V3_UPLOAD_IDLE_MS);
  const before = snapshot();
  const recover = failBefore("UPDATE OF state ON blobs WHEN NEW.state = 'pending_delete'");
  await expect(engine.blobs.runGc()).rejects.toThrow("injected write failure");
  expect(snapshot()).toEqual(before);
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  recover();
  expect(await engine.blobs.runGc()).toBe(clock.now() + V3_DELETE_GRACE_MS);
  expect(read(rootId)).toBeNull();
  expect(read(pageId)?.state).toBe("pending_delete");
  expect(read(blockId)?.state).toBe("live");
  expect(usage()).toBe(2 * 64);
});

it("retries a storage success after the usage write failed without releasing bytes twice", async () => {
  const { start, engine, snapshot, failBefore, blobStorage, read, usage } = await fixture();
  start(blockId, null, 0).close();
  const before = snapshot();
  const recover = failBefore("UPDATE OF storage_used_bytes ON coordinator_state");
  await expect(engine.blobs.runGc()).rejects.toThrow("injected write failure");
  expect(read(blockId)?.state).toBe("deleting");
  expect(usage()).toBe(64);
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
  recover();
  await engine.blobs.runGc();
  await engine.blobs.runGc();
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(2);
  expect(blobStorage.deleteMany.mock.calls[1]).toEqual(blobStorage.deleteMany.mock.calls[0]);
  expect(read(blockId)).toBeNull();
  expect(usage()).toBe(0);
  expect(snapshot().state?.usageEpoch).toBe(before.state!.usageEpoch + 1);
});

it("rejects stale write results, including after cancellation and removal of the final edge", async () => {
  const { start, snapshot, clock, engine, read, db, usage, work } = await fixture();
  const upload = start(rootId, "block", 1);
  upload.attach(rootId, [block(blockId)]);
  const generation = read(blockId)!.storageGeneration;
  const checksum = Buffer.alloc(32, 1);
  db.update(blobs)
    .set({ ioUntil: 300, cipherSha256: checksum })
    .where(eq(blobs.blobId, blockId))
    .run();
  const confirm = (ioUntil: number, digest = checksum) =>
    work.run((stores) =>
      confirmObject(
        stores,
        {
          transferId: upload.transferId,
          rootGeneration: upload.rootGeneration,
          blobId: blockId,
          ioUntil,
          generation,
          sizeBytes: 64,
          checksum: digest,
        },
        clock.now(),
        { row: stores.objects.read(blockId), upload: stores.uploads.read(upload.transferId) },
      ),
    );
  const before = snapshot();
  expect(() => confirm(200)).toThrow("invalid_object");
  expect(() => confirm(300, Buffer.alloc(32))).toThrow("checksum_mismatch");
  expect(() => confirm(300, Buffer.alloc(31))).toThrow("invalid_object");
  expect(snapshot()).toEqual(before);
  upload.close();
  clock.advanceTo(301);
  await engine.blobs.runGc();
  expect(snapshot().edges).toEqual([]);
  expect(snapshot().transfers).toEqual([]);
  expect(usage()).toBe(64);
  expect(() => confirm(300)).toThrow("upload_not_open");
  const release = (id: string) =>
    work.run((stores) => releaseUnconfirmedWrite(stores, blockId, id, 300, clock.now()));
  expect(release(upload.rootGeneration)).toBe(false);
  expect(read(blockId)?.ioUntil).toBe(300);
  expect(release(generation)).toBe(true);
  await engine.blobs.runGc();
  expect(usage()).toBe(0);
});
