import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import {
  confirmUpload,
  restoredSessions,
  uploadPlan,
} from "../../../../../test/helpers/upload-sessions";
import { commitMutation, sealUpload } from "../../../../../test/helpers/v3-commit";
import { block, page } from "../../../../../test/helpers/v3-objects";
import { testId } from "../../../../../test/helpers/uuid";
import { blobObjectKey } from "../../../platform/blob/object-key";
import { READ_LEASE_MS } from "../../domain/transfers/download";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";

afterEach(closeAllTestSqliteCoordinators);

async function fixture(kind: "page" | "block" = "page") {
  const f = await createGcFixture();
  const { uploads, entries, downloads } = f.engine;
  const plan = uploadPlan("first", kind, 1);
  const file = await sealUpload(uploads, author, plan);
  await entries.commitV3(author, { mutations: [file] });
  const rootId = plan.root.blobId;
  const ref = { entryId: plan.entryId, revision: 1, rootId, readId: testId("lease") };
  const read = { rootId, readId: ref.readId };
  const p = testId("page-" + plan.transferId);
  const b = testId("child-" + plan.transferId);
  const { stores } = f.sqlite.unitOfWork;
  const lease = () => stores.leases.findRead(ref.readId);
  const get = (objectId: string, pageId?: string) =>
    downloads.get(author, { ...read, objectId, pageId });
  f.blobStorage.download.mockImplementation(async () => new Response(new Uint8Array(64)).body);
  return { ...f, uploads, entries, downloads, plan, rootId, ref, read, stores, p, b, lease, get };
}

it.each(["block", "page"] as const)(
  "authorizes each exact %s path and streams only the stored generation",
  async (kind) => {
    const f = await fixture(kind);
    const { downloads, rootId, p, b, read } = f;
    const pageId = kind === "page" ? p : undefined;
    await expect(f.get(rootId)).rejects.toThrow("read_expired");
    await expect(f.get(b, pageId)).rejects.toThrow("read_expired");
    await expect(downloads.members(author, read)).rejects.toThrow("read_expired");
    await expect(
      downloads.get(author, { rootId, objectId: rootId, entryId: f.ref.entryId, revision: 1 }),
    ).rejects.toThrow("invalid_root_kind");
    expect(await downloads.acquire(author, f.ref)).toEqual({ expiresAt: 100 + READ_LEASE_MS });
    expect(await downloads.members(author, read)).toEqual({
      after: null,
      parentId: rootId,
      children: [{ blobId: pageId ?? b, kind, sizeBytes: 64 }],
    });
    if (pageId) {
      expect(await downloads.members(author, { ...read, parentId: p })).toEqual({
        after: null,
        parentId: p,
        children: [{ blobId: b, kind: "block", sizeBytes: 64 }],
      });
      await expect(f.get(b)).rejects.toThrow("invalid_object_path");
    }
    await expect(downloads.members(author, { ...read, parentId: b })).rejects.toThrow(
      "invalid_object_path",
    );
    await expect(f.get(b, b)).rejects.toThrow("invalid_object_path");
    await expect(f.get(p, p)).rejects.toThrow("invalid_object_path");
    await expect(f.get(rootId, p)).rejects.toThrow("invalid_object_path");
    await expect(
      downloads.get(author, { entryId: f.ref.entryId, revision: 1, rootId: b, objectId: b }),
    ).rejects.toThrow("invalid_reference");
    expect(f.blobStorage.download).not.toHaveBeenCalled();
    for (const id of pageId ? [rootId, p, b] : [rootId, b]) {
      const { body } = await f.get(id, id === b ? pageId : undefined);
      const row = f.stores.objects.read(id)!;
      expect(f.blobStorage.download).toHaveBeenLastCalledWith(
        blobObjectKey(author.vaultId, id, {
          kind: row.kind,
          generation: row.storageGeneration,
        }),
        expect.any(AbortSignal),
      );
      expect((await new Response(body).arrayBuffer()).byteLength).toBe(64);
    }
    expect(f.lease()).not.toBeNull();
    expect(await downloads.release(author, read)).toBe(true);
    expect(await downloads.release(author, read)).toBe(false);
    await expect(f.get(rootId)).rejects.toThrow("read_expired");
  },
);

it("never follows a reused page to another parent, its sibling page, or a block under the wrong page", async () => {
  const f = await fixture();
  const { downloads, uploads, entries, p, b, ref, read } = f;
  await downloads.acquire(author, ref);
  const next = { ...uploadPlan("next", "page", 2), baseRevision: 1 };
  const { transferId, root } = next;
  const q = testId("second-page");
  const x = testId("second-block");
  await uploads.begin(author, next);
  const both = [page(p, "reuse"), page(q)].sort((a, b) => (a.blobId < b.blobId ? -1 : 1));
  await uploads.declare(author, { transferId, parentId: root.blobId, batch: 0, children: both });
  await uploads.declare(author, { transferId, parentId: q, batch: 0, children: [block(x)] });
  await confirmUpload(uploads, author, next, block(x), q);
  await confirmUpload(uploads, author, next, page(q));
  await confirmUpload(uploads, author, next);
  await uploads.seal(author, transferId);
  await entries.commitV3(author, { mutations: [commitMutation(next)] });
  const other = { rootId: root.blobId, readId: testId("lease-2") };
  await downloads.acquire(author, { ...other, entryId: ref.entryId, revision: 2 });
  await expect(f.get(q)).rejects.toThrow("invalid_object_path");
  await expect(f.get(x, q)).rejects.toThrow("invalid_object_path");
  await expect(f.get(x, p)).rejects.toThrow("invalid_object_path");
  await expect(f.get(root.blobId)).rejects.toThrow("invalid_object_path");
  await expect(downloads.members(author, { ...read, parentId: q })).rejects.toThrow(
    "invalid_object_path",
  );
  await expect(downloads.get(author, { ...other, objectId: b, pageId: q })).rejects.toThrow(
    "invalid_object_path",
  );
  for (const lease of [other, read]) {
    const result = await downloads.members(author, { ...lease, parentId: p });
    expect(result.children).toEqual([{ kind: "block", blobId: b, sizeBytes: 64 }]);
    const { body } = await downloads.get(author, { ...lease, objectId: b, pageId: p });
    await body.cancel();
  }
  await downloads.release(author, read);
  f.clock.advanceTo(100 + V3_DELETE_GRACE_MS);
  await downloads.acquire(author, {
    ...other,
    readId: testId("new"),
    entryId: ref.entryId,
    revision: 2,
  });
  await f.engine.blobs.runGc();
  expect(f.stores.objects.read(f.rootId)).toBeNull();
  expect(f.stores.objects.read(p)?.state).toBe("live");
  expect(f.stores.objects.read(b)?.state).toBe("live");
});

it("binds a read to its device, user, revision and root across coordinator restarts", async () => {
  const f = await fixture();
  const { downloads, ref, read, rootId, plan } = f;
  await downloads.acquire(author, ref);
  const restarted = restoredSessions(f.sqlite.handle, f.clock.now, f.blobStorage).downloads;
  f.clock.advanceTo(200);
  expect(await restarted.acquire(author, ref)).toEqual({ expiresAt: 200 + READ_LEASE_MS });
  for (const other of [
    { ...author, userId: "peer" },
    { ...author, localVaultId: testId("peer") },
  ]) {
    await expect(restarted.acquire(other, ref)).rejects.toThrow("read_forbidden");
    await expect(restarted.release(other, read)).rejects.toThrow("read_forbidden");
    await expect(restarted.get(other, { ...read, objectId: rootId })).rejects.toThrow(
      "read_forbidden",
    );
    await expect(restarted.members(other, read)).rejects.toThrow("read_forbidden");
  }
  await expect(restarted.acquire(author, { ...ref, revision: 2 })).rejects.toThrow("read_conflict");
  await expect(restarted.acquire(author, { ...ref, rootId: testId("other") })).rejects.toThrow(
    "read_forbidden",
  );
  await expect(restarted.acquire(author, { ...ref, readId: plan.transferId })).rejects.toThrow(
    "read_conflict",
  );
  expect(await f.uploads.cancel(author, read.readId)).toBe(false);
  await expect(f.uploads.renew(author, read.readId)).rejects.toThrow("upload_not_found");
  expect(f.lease()?.expiresAt).toBe(200 + READ_LEASE_MS);
  await restarted.release(author, read);
  expect(f.lease()).toBeNull();
});

it("renews an existing read past history expiry, refuses new readers and collects on final release", async () => {
  const f = await fixture();
  const { downloads, ref, read } = f;
  await f.entries.commitV3(author, {
    mutations: [
      {
        op: "delete",
        contentRef: null,
        entryId: ref.entryId,
        mutationId: testId("delete"),
        baseRevision: 1,
        encryptedMetadata: envelope("sealed"),
      },
    ],
  });
  const expiry = 100 + 86_400_000;
  f.clock.advanceTo(expiry - 1);
  await downloads.acquire(author, ref);
  f.clock.advanceTo(expiry);
  await f.engine.blobs.runGc();
  await expect(downloads.acquire(author, { ...ref, readId: testId("second") })).rejects.toThrow(
    "invalid_reference",
  );
  expect(await downloads.acquire(author, ref)).toEqual({ expiresAt: expiry + READ_LEASE_MS });
  const { body } = await f.get(f.b, f.p);
  await body.cancel();
  expect(f.stores.objects.read(ref.rootId)?.state).toBe("live");
  await downloads.release(author, read);
  expect(f.stores.objects.read(ref.rootId)?.state).toBe("pending_delete");
  f.clock.advanceTo(expiry + V3_DELETE_GRACE_MS);
  await f.engine.blobs.runGc();
  expect(f.stores.objects.read(ref.rootId)).toBeNull();
});

it.each(["expiry", "release"] as const)(
  "stops an active page GET on lease %s and respects an earlier renewal",
  async (event) => {
    const f = await fixture();
    const cancel = vi.fn();
    f.blobStorage.download.mockResolvedValueOnce(new ReadableStream({ cancel }));
    await f.downloads.acquire(author, f.ref);
    const { body } = await f.get(f.p);
    const rejection = body
      .getReader()
      .read()
      .catch((error) => error);
    f.clock.advanceTo(200);
    await f.downloads.acquire(author, f.ref);
    f.clock.advanceTo(100 + READ_LEASE_MS);
    expect(cancel).not.toHaveBeenCalled();
    if (event === "expiry") {
      f.clock.advanceTo(200 + READ_LEASE_MS);
      await expect(f.downloads.acquire(author, f.ref)).rejects.toThrow("read_expired");
    } else {
      await f.downloads.release(author, f.read);
    }
    expect(await rejection).toBeInstanceOf(Error);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(f.get(f.p)).rejects.toThrow("read_expired");
  },
);

async function pauseForQuota(f: Awaited<ReturnType<typeof fixture>>) {
  const discarded = { ...uploadPlan("discarded"), entryId: testId("other") };
  await f.uploads.begin(author, discarded);
  await f.uploads.cancel(author, discarded.transferId);
  await f.limit(f.usage());
  const hold = f.holdNextDeletion();
  const reserve = f.uploads.begin(author, { ...uploadPlan("pressure"), entryId: testId("third") });
  await hold.started;
  return { reserve, resume: hold.release };
}

it("cancels queued reads before they pin a manifest and permits a fresh acquire with the same ID", async () => {
  const f = await fixture();
  const { reserve, resume } = await pauseForQuota(f);
  const start = () => f.downloads.acquire(author, f.ref);
  const pending = [start(), start()];
  try {
    expect(await f.downloads.release(author, f.read)).toBe(false);
  } finally {
    resume();
  }
  await Promise.all([
    reserve,
    ...pending.map((task) => expect(task).rejects.toThrow("read_cancelled")),
  ]);
  expect(f.lease()).toBeNull();
  await expect(f.downloads.members(author, f.read)).rejects.toThrow("read_expired");
  await expect(start()).resolves.toHaveProperty("expiresAt");
});

it("scopes a queued cancellation and keeps later requests independent of the cancelled group", async () => {
  const f = await fixture();
  const { reserve, resume } = await pauseForQuota(f);
  const old = f.downloads.acquire(author, f.ref);
  try {
    await f.downloads.release(author, f.read);
    const retries = [f.downloads.acquire(author, f.ref), f.downloads.acquire(author, f.ref)];
    await f.downloads.release({ ...author, localVaultId: testId("other device") }, f.read);
    await f.downloads.release({ ...author, userId: "other" }, f.read);
    await f.downloads.release(author, { ...f.read, rootId: testId("other manifest") });
    await expect(f.downloads.release({ ...author, authExpiresAt: 1 }, f.read)).rejects.toThrow(
      "invalid_token",
    );
    resume();
    await Promise.all([reserve, expect(old).rejects.toThrow("read_cancelled"), ...retries]);
    expect(f.lease()).toMatchObject(f.ref);
  } finally {
    resume();
  }
});

it("allows a renewal during quota cleanup and rechecks queued reads before opening storage", async () => {
  const f = await fixture();
  await f.downloads.acquire(author, f.ref);
  const { reserve, resume } = await pauseForQuota(f);
  const actor = { ...author, authExpiresAt: 150 };
  const get = f.downloads.get(actor, { ...f.read, objectId: f.rootId });
  const open = f.downloads.acquire(actor, { ...f.ref, readId: testId("queued") });
  try {
    f.clock.advanceTo(200);
    expect(await f.downloads.acquire(author, f.ref)).toEqual({ expiresAt: 200 + READ_LEASE_MS });
    expect(f.blobStorage.download).not.toHaveBeenCalled();
  } finally {
    resume();
  }
  await Promise.all([
    reserve,
    expect(get).rejects.toThrow("invalid_token"),
    expect(open).rejects.toThrow("invalid_token"),
  ]);
  expect(f.blobStorage.download).not.toHaveBeenCalled();
});

it("rechecks a lease expiring between authorization and the first storage call", async () => {
  const f = await fixture();
  const { expiresAt } = await f.downloads.acquire(author, f.ref);
  let now = expiresAt - 1;
  const { downloads } = restoredSessions(f.sqlite.handle, () => now, f.blobStorage);
  const result = downloads.get(author, { ...f.read, objectId: f.rootId });
  now = expiresAt;
  await expect(result).rejects.toThrow("read_expired");
  expect(f.blobStorage.download).not.toHaveBeenCalled();
});
