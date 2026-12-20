import { publish } from "./v3-binary";
import { expect, vi } from "vitest";
import { child, expectCiphertext, json, manifestReader, mutation, object, plan } from "./v3-client";
import {
  commit,
  expectUsage,
  hello,
  states,
  type MaintainedVault,
  type SyncDevice,
  type TestSocket,
} from "./v3-socket";

// The restart must drop in-memory state while preserving the vault, object store,
// device identity and the exact requests saved by the client.
export async function verifyRestart(
  device: SyncDevice,
  restart: (socket: TestSocket) => Promise<{ device: SyncDevice; socket: TestSocket }>,
) {
  const socket = await hello(device);
  const file = plan(object("manifest"));
  const block = object("block", 52);
  await json(device.begin(file, "block", 1));
  await json(device.declare(file, [child(block)]));
  await json(device.put(file, block));
  await json(device.put(file, file.root));
  await json(device.seal(file));
  const original = mutation(file);
  const saved = await commit(socket, original);
  expect(saved).toMatchObject({ cursor: 1, results: [{ status: "accepted", revision: 1 }] });
  const read = manifestReader(device, file.root.blobId);
  await json(read.acquire(file.entryId, 1));

  const inProgress = plan(object("manifest", 91));
  const other = object("block", 83);
  await json(device.begin(inProgress, "block", 1));
  await json(device.declare(inProgress, [child(other)]));
  await json(device.put(inProgress, other));
  const pending = plan();
  const combined = plan();
  // Simulate losing the batch acknowledgement. Only one of these sealed
  // transfers is published before the process goes away.
  const lost = await device.batch(pending, combined);
  expect(lost.status).toBe(200);
  await lost.body?.cancel();
  const published = await publish(socket, combined);
  expect(published).toMatchObject({ status: "accepted", cursor: 2, revision: 1 });

  const { device: recovered, socket: resumed } = await restart(socket);
  expect(await json(recovered.batch(combined, pending))).toMatchObject({
    results: [{ status: "receipt", cursor: 2 }, { status: "sealed" }],
  });
  expect(await commit(resumed, original)).toMatchObject({ cursor: 1, results: saved.results });
  expect(await json(recovered.begin(file, "block", 1))).toMatchObject({
    phase: "receipt",
    cursor: 1,
  });
  expect(await commit(resumed, mutation(combined))).toMatchObject({
    cursor: 2,
    results: [published],
  });
  expect(await publish(resumed, combined)).toEqual(published);
  await expectCiphertext(
    recovered.direct(combined.root.blobId, combined.entryId, 1),
    combined.root,
  );
  expect(await states(resumed)).toMatchObject({
    targetCursor: 2,
    entries: [
      { revision: 1, contentRef: original.contentRef },
      { revision: 1, contentRef: mutation(combined).contentRef },
    ],
  });
  const lease = manifestReader(recovered, file.root.blobId, read.readId);
  await expectCiphertext(lease.get(block.blobId), block);
  expect((await lease.release()).status).toBe(204);
  expect(await json(recovered.status(inProgress))).toMatchObject({
    phase: "open",
    children: [{ blobId: other.blobId, state: "live" }],
  });
  expect(await json(recovered.declare(inProgress, [child(other)]))).toMatchObject({
    replay: true,
    missingIds: [],
  });
  await json(recovered.put(inProgress, inProgress.root));
  await json(recovered.seal(inProgress));
  expect(await json(recovered.begin(pending))).toMatchObject({ phase: "sealed" });
  expect(await commit(resumed, mutation(pending), mutation(inProgress))).toMatchObject({
    cursor: 4,
    results: [
      { status: "accepted", cursor: 3 },
      { status: "accepted", cursor: 4 },
    ],
  });
  await expectCiphertext(recovered.direct(pending.root.blobId, pending.entryId, 1), pending.root);
  const completed = manifestReader(recovered, inProgress.root.blobId);
  await json(completed.acquire(inProgress.entryId, 1));
  await expectCiphertext(completed.get(other.blobId), other);
  expect((await completed.release()).status).toBe(204);
  expect(await commit(resumed, original)).toMatchObject({ cursor: 1, results: saved.results });
  expect(await states(resumed, 4)).toMatchObject({ targetCursor: 4, entries: [] });
  const storageUsedBytes = [
    file.root,
    block,
    pending.root,
    inProgress.root,
    other,
    combined.root,
  ].reduce((n, item) => n + item.sizeBytes, 0);
  await expectUsage(resumed, 4, storageUsedBytes);
}

export async function verifyStorageRecovery({ owner, peer, maintenance }: MaintainedVault) {
  const writer = await hello(owner);
  const observer = await hello(peer);
  const file = plan();
  const pending = { status: "pending", transferId: file.transferId };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await publish(writer, file)).toEqual(pending);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "[sync-coordinator] ciphertext storage outcome uncertain",
      {
        error: expect.any(Error),
      },
    );
  } finally {
    log.mockRestore();
  }
  expect(await json(owner.status(file))).toMatchObject({
    phase: "open",
    root: { state: "writing" },
  });
  expect(await publish(writer, file)).toEqual(pending);
  expect(await states(observer)).toMatchObject({ targetCursor: 0, entries: [] });
  expect(await maintenance.sql("SELECT cursor FROM mutation_receipts")).toEqual([]);
  await maintenance.sql("UPDATE blobs SET io_until = 1 WHERE io_until IS NOT NULL");
  await maintenance.sql("UPDATE maintenance_jobs SET due_at = 1 WHERE key = 'blob_io'");
  await maintenance.alarm();
  expect(await json(owner.status(file))).toMatchObject({
    phase: "sealed",
    root: { state: "live" },
  });
  expect(await states(observer)).toMatchObject({ targetCursor: 0, entries: [] });
  expect(observer.messages.some((m) => m.type === "cursor_advanced")).toBe(false);
  const saved = await publish(writer, file);
  expect(saved).toMatchObject({ status: "accepted", cursor: 1, revision: 1 });
  expect(await observer.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 1 });
  expect(await publish(writer, file)).toEqual(saved);
  await expectCiphertext(peer.direct(file.root.blobId, file.entryId, 1), file.root);
  await expectUsage(writer, 1, file.root.sizeBytes);
  expect(observer.messages.some((m) => m.type === "cursor_advanced")).toBe(false);
  return file;
}
