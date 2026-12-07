import { expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { createDeferred } from "../../test-support/clock/deferred";
import { queueMutation, queueNewFile, syncedEntry } from "../../test-support/fixtures/sync";
import { observePath } from "./event-helpers";
import { webCryptoHost } from "../../crypto/web-crypto";
import { createPushService, createPushSession } from "./helpers";

it("passes the original snapshot and cached bytes to the transaction without serializing the file", async ({ store }) => {
  const bytes = new TextEncoder().encode("body");
  await queueNewFile(store, "note", bytes);
  let uploaded: Uint8Array | undefined;
  const service = createPushService(store, {
    fileReader: { readBytes: async () => bytes },
    blobClient: { async uploadBlob(_vault, _blob, body) {
      uploaded = Object.assign(body, { toJSON() { throw new Error("Serialized file bytes"); } });
    } },
  });
  const read = vi.spyOn(store, "readPushEntries");
  const commit = vi.spyOn(store, "commitPushEntries");
  await service.pushPendingMutations(createPushSession(async ({ entryId }) => ({ entryId, revision: 1, cursor: 1 })));
  const [write] = commit.mock.calls[0][0];
  expect(write.expected).toBe((await read.mock.results[0].value)[0]);
  expect(uploaded).toBeDefined();
  expect(write.blob?.encryptedBytes).toBe(uploaded);
});

it("joins concurrent rebases before returning the original rejection and releasing the entry lock", async ({ store, onTestFinished }) => {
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
  const commit = vi.spyOn(store, "commitPushEntries");
  const session = createPushSession(async ({ entryId }) => {
    await queue("edit");
    rebasing = true;
    return { entryId, revision: 1, cursor: 1 };
  });
  const rejected = expect(createPushService(store).pushPendingMutations(session)).rejects.toBe(failure);
  await started.promise;
  const next = observePath(store, "a.md", async () => { events.push("unlocked"); });
  gate.resolve();
  await Promise.all([rejected, next]);
  expect(events).toEqual(["decrypted", "unlocked"]);
  expect(commit).not.toHaveBeenCalled();
});
