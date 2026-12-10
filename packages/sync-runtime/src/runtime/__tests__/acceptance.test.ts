import { expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { createDeferred } from "../../test-support/clock/deferred";
import { queueMutation, queueNewFile, syncedEntry } from "../../test-support/fixtures/sync";
import { createRecorder } from "./event-helpers";
import { webCryptoHost } from "../../crypto/web-crypto";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { syncOnce } from "./sync-session";
import { createPushService, createPushSession, readFiles } from "./helpers";
import { pushNow } from "../../test-support/scheduler";

it("ignores a commit reply when JS reattaches the same store during the request", async ({ store }) => {
  const bytes = new TextEncoder().encode("body");
  await queueNewFile(store, "note", bytes);
  const pending = await store.getDirtyEntryMutation("entry-note");
  const service = createPushService(store, {
    fileReader: readFiles({ "Folder/note.md": bytes }),
    blobClient: { async uploadBlob() {} },
  });
  const onError = vi.fn();
  const session = createPushSession(async ({ entryId }) => {
    loop.detachStore();
    loop.setStore(store);
    return { entryId, revision: 1, cursor: 1 };
  });
  const loop = service.openLoop(session, { onError });
  try {
    await loop.startAutoSync();
    await pushNow(loop);
    expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during push."));
    expect(await store.getDirtyEntryMutation("entry-note")).toEqual(pending);
    expect(await store.getCursor()).toBe(0);
  } finally {
    await loop.dispose();
  }
});

it("passes the cached bytes to the transaction without serializing the file", async ({ store }) => {
  const bytes = new TextEncoder().encode("body");
  await queueNewFile(store, "note", bytes);
  let uploaded: Uint8Array | undefined;
  const written: unknown[] = [];
  const transact = store.transactEntries.bind(store);
  vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) => transact(reads, (rows, hashes) => {
    const writes = decide(rows, hashes);
    if (reads.op === "commitPush") written.push(...writes?.blobs.map(blob => blob.encryptedBytes) ?? []);
    return writes;
  }));
  const session = createPushSession(async ({ entryId }) => ({ entryId, revision: 1, cursor: 1 }));
  const vault = createVaultAdapter({ "Folder/note.md": bytes });
  const { errors } = await syncOnce(store, vault, {}, session, {
    async uploadBlob(_vault, _blob, body) {
      uploaded = Object.assign(body, { toJSON() { throw new Error("Serialized file bytes"); } });
    },
  });
  expect(errors).toEqual([]);
  expect(uploaded).toBeDefined();
  expect(written).toEqual([uploaded]);
  expect(written[0]).toBe(uploaded);
});

it("joins concurrent rebases before reporting the original error and releasing the entry lock", async ({ store, onTestFinished }) => {
  const ids = ["a", "b"];
  async function queue(version: string) {
    for (const entryId of ids) await queueMutation(store, {
      entryId, mutationId: version + entryId, path: entryId + ".md", op: "delete", blobId: null, hash: null,
    });
  }
  await store.upsertEntry(syncedEntry({ entryId: "a", path: "a.md", blobId: "base", hash: "base" }));
  await queue("sent");
  const failure = new Error("authentication failed");
  const gate = createDeferred();
  const started = createDeferred();
  const events: string[] = [];
  let rebasing = false;
  // Rust opens the metadata during the rebase. Its authenticated data names the entry.
  const open = webCryptoHost.open.bind(webCryptoHost);
  const spy = vi.spyOn(webCryptoHost, "open").mockImplementation(async (key, nonce, aad, sealed, start) => {
    const [format, , entryId] = new TextDecoder().decode(aad).split("\n");
    if (rebasing && format === "synch.sync-metadata") {
      if (entryId === "a") throw failure;
      started.resolve();
      await gate.promise;
      events.push("decrypted");
    }
    return open(key, nonce, aad, sealed, start);
  });
  onTestFinished(() => { gate.resolve(); spy.mockRestore(); });
  const transact = store.transactEntries.bind(store);
  const commits: unknown[] = [];
  vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) => {
    if (reads.op === "commitPush") commits.push(reads);
    return transact(reads, decide);
  });
  const session = createPushSession(async ({ entryId }) => {
    await queue("edit");
    rebasing = true;
    return { entryId, revision: 1, cursor: 1 };
  });
  const syncing = syncOnce(store, createVaultAdapter(), {}, session);
  await started.promise;
  const next = createRecorder(store).delete("a.md").then(() => { events.push("unlocked"); });
  gate.resolve();
  const [{ errors }] = await Promise.all([syncing, next]);
  expect(errors[0]).toBe(failure);
  expect(events).toEqual(["decrypted", "unlocked"]);
  expect(commits).toEqual([]);
});
