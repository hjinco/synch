import { expect, it, vi } from "vitest";
import type { BlobObjectRepository } from "../../src/server/engine";
import { publish } from "./v3-binary";
import { verifyStorageRecovery } from "./v3-recovery";
import { afterBlockPut } from "./v3-socket-load";
import {
  beginHeaders,
  child,
  expectCiphertext,
  json,
  manifestReader,
  mutation,
  object,
  plan,
} from "./v3-client";
import {
  commit,
  expectUsage,
  hello,
  states,
  type LifecycleFixture,
  type SyncDevice,
  type TestSocket,
} from "./v3-socket";

async function publishTree(device: SyncDevice, writer: TestSocket) {
  const file = plan(object("manifest", 96));
  const page = object("page", 64);
  const block = object();
  await json(device.begin(file, "page", 1));
  await json(device.declare(file, [child(page, "new", 1)]));
  await json(device.declare(file, [child(block)], page.blobId));
  await json(device.put(file, block, page.blobId));
  await json(device.put(file, page));
  await json(device.put(file, file.root));
  await json(device.seal(file));
  expect(await commit(writer, mutation(file))).toMatchObject({
    results: [{ status: "accepted", cursor: 1 }],
  });
  return { file, page, block, size: file.root.sizeBytes + page.sizeBytes + block.sizeBytes };
}

export function lifecycleChecks(setup: LifecycleFixture, storage: BlobObjectRepository) {
  it("probes a lost storage acknowledgement without a second PUT or premature publication", async () => {
    const fixture = await setup();
    const writes = afterBlockPut(storage, async () => {
      throw new Error("storage reply lost");
    });
    try {
      await verifyStorageRecovery(fixture);
      expect(writes).toHaveBeenCalledOnce();
    } finally {
      writes.mockRestore();
    }
  });

  it("revokes a member between upload bytes and EOF and between leased manifest reads", async () => {
    const { owner, invite, maintenance } = await setup();
    const { member, revoke } = await invite();
    const writer = await hello(owner);
    const memberSocket = await hello(member);
    const { file, page, block, size } = await publishTree(owner, writer);
    const read = manifestReader(member, file.root.blobId);
    await json(read.acquire(file.entryId, 1));
    await expectCiphertext(read.get(page.blobId), page);
    await expectCiphertext(read.get(block.blobId, page.blobId), block);

    const uploading = plan();
    const eof = Promise.withResolvers<void>();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(uploading.root.bytes);
      },
      async pull(c) {
        await eof.promise;
        c.close();
      },
    });
    const pending = member.send(
      "transfers/" + uploading.transferId,
      "PUT",
      body,
      await beginHeaders(uploading),
    );
    try {
      await vi.waitFor(
        async () => {
          expect(await json(member.status(uploading))).toMatchObject({
            phase: "open",
            root: { state: "missing" },
          });
        },
        { timeout: 4_000 },
      );
      await expectUsage(writer, 1, size + uploading.root.sizeBytes);
      await revoke();
      expect(await memberSocket.closed).toMatchObject({ code: 1012 });
    } finally {
      eof.resolve();
    }
    for (const request of [
      () => pending,
      () => member.status(uploading),
      () => member.begin(uploading),
      () => read.get(block.blobId, page.blobId),
      () => read.members(),
      () => read.acquire(file.entryId, 1),
    ]) {
      const response = await request();
      expect(response.status, await response.text()).toBe(403);
    }
    expect(await states(writer)).toMatchObject({
      targetCursor: 1,
      entries: [{ entryId: file.entryId }],
    });
    expect(await maintenance.sql("SELECT cursor FROM mutation_receipts")).toEqual([{ cursor: 1 }]);

    // Expire just the outstanding leases. Collection still has to retire and uncharge the abandoned upload.
    await maintenance.sql("UPDATE transfers SET expires_at = 1 WHERE phase = 'open'");
    await maintenance.collect();
    await maintenance.sql(
      "UPDATE blobs SET delete_after = 1 WHERE state IN ('staged', 'pending_delete')",
    );
    await maintenance.collect();
    expect(await maintenance.sql("SELECT direction FROM transfers WHERE phase = 'open'")).toEqual(
      [],
    );
    await expectUsage(writer, 1, size);
    const current = manifestReader(owner, file.root.blobId);
    await json(current.acquire(file.entryId, 1));
    await expectCiphertext(current.get(block.blobId, page.blobId), block);
    expect((await current.release()).status).toBe(204);
  });

  it("revives a shared page while the previous manifest is being removed from storage", async () => {
    const { owner, peer, maintenance } = await setup();
    const writer = await hello(owner);
    const { file, page, block } = await publishTree(owner, writer);
    const replacement = plan(object(), file.entryId, 1);
    expect(await publish(writer, replacement)).toMatchObject({ status: "accepted", cursor: 2 });
    const next = plan(object("manifest", 80), file.entryId, 2);
    await json(owner.begin(next, "page", 1));
    await maintenance.sql("UPDATE blobs SET delete_after = 1 WHERE state = 'pending_delete'");
    const gate = Promise.withResolvers<void>();
    const remove = Reflect.get(storage, "deleteMany");
    const deletion = vi.spyOn(storage, "deleteMany").mockImplementationOnce(async function (
      this: BlobObjectRepository,
      keys,
    ) {
      await gate.promise;
      return remove.call(this, keys);
    });
    const collecting = maintenance.collect();
    try {
      await vi.waitFor(
        () => {
          expect(deletion).toHaveBeenCalledExactlyOnceWith([
            expect.stringContaining(file.root.blobId),
          ]);
        },
        { timeout: 4_000 },
      );
      expect(await json(owner.declare(next, [child(page, "reuse")]))).toMatchObject({
        missingIds: [],
      });
      await json(owner.put(next, next.root));
      await json(owner.seal(next));
      expect(await commit(writer, mutation(next))).toMatchObject({
        results: [{ status: "accepted", cursor: 3 }],
      });
    } finally {
      gate.resolve();
      deletion.mockRestore();
      await collecting;
    }
    await maintenance.sql("UPDATE blobs SET delete_after = 1 WHERE state = 'pending_delete'");
    await maintenance.collect();
    const latest = manifestReader(peer, next.root.blobId);
    await json(latest.acquire(file.entryId, 3));
    await expectCiphertext(latest.get(page.blobId), page);
    await expectCiphertext(latest.get(block.blobId, page.blobId), block);
    expect((await latest.release()).status).toBe(204);
    expect((await manifestReader(peer, file.root.blobId).acquire(file.entryId, 1)).status).toBe(
      409,
    );
    const retained =
      page.sizeBytes + block.sizeBytes + replacement.root.sizeBytes + next.root.sizeBytes;
    await expectUsage(writer, 3, retained);
  });
}
