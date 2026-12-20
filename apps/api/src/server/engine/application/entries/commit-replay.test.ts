import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";

afterEach(closeAllTestSqliteCoordinators);

function upsert(name: string, entry = name, baseRevision = 0) {
  return {
    entryId: testId(entry),
    mutationId: testId(name),
    op: "upsert" as const,
    baseRevision,
    blobId: testId(name),
    encryptedMetadata: name,
  };
}

it("limits new v2 metadata by UTF-8 bytes without blocking siblings or replays", async () => {
  const { engine, upload, blobStorage } = await createTestEngine();
  const exact = { ...upsert("exact"), encryptedMetadata: "한".repeat(2730) + "ab" };
  const over = { ...upsert("over"), encryptedMetadata: exact.encryptedMetadata + "c" };
  await upload(exact.blobId, 10);
  using exists = vi.spyOn(blobStorage, "exists");
  const batch = await engine.entries.commit(author, { mutations: [over, exact] });
  expect(exists).toHaveBeenCalledExactlyOnceWith(testBlobKey("exact"));
  expect(batch).toMatchObject({
    cursor: 1,
    results: [{ status: "rejected", code: "metadata_too_large" }, { status: "accepted" }],
  });
  expect(
    await engine.entries.commit(author, {
      mutations: [{ ...exact, encryptedMetadata: over.encryptedMetadata }],
    }),
  ).toMatchObject({ broadcastCursor: null, results: [batch.results[1]] });
});

it("returns v2 replays without object storage and checks access first", async () => {
  const { engine, upload, blobStorage } = await createTestEngine();
  const original = upsert("original");
  await upload(original.blobId, 10);
  const first = await engine.entries.commit(author, { mutations: [original] });
  using exists = vi
    .spyOn(blobStorage, "exists")
    .mockRejectedValue(new Error("storage unavailable"));
  // V2 identifies a replay by the entry's last mutation ID, even if other fields differ.
  const retry = {
    ...original,
    mutationId: ` ${original.mutationId} `,
    baseRevision: 5,
    blobId: testId("other"),
  };
  await expect(engine.entries.commit(author, { mutations: [retry, original] })).resolves.toEqual({
    cursor: 1,
    broadcastCursor: null,
    results: [
      first.results[0],
      expect.objectContaining({ status: "rejected", code: "duplicate_mutation_id" }),
    ],
  });
  engine.vault.setSyncPause(author.vaultId, "repair");
  await expect(engine.entries.commit(author, { mutations: [original] })).rejects.toMatchObject({
    code: "sync_paused",
  });
  expect(exists).not.toHaveBeenCalled();
});

it("preflights only new writes in an ordered batch with replays and duplicates", async () => {
  const { engine, upload, blobStorage } = await createTestEngine();
  const original = upsert("first", "note");
  const update = upsert("second", "note", 1);
  await upload(original.blobId, 10);
  await upload(update.blobId, 11);
  await engine.entries.commit(author, { mutations: [original] });
  using exists = vi.spyOn(blobStorage, "exists");
  const duplicate = { ...upsert("unused"), mutationId: original.mutationId };
  await expect(
    engine.entries.commit(author, { mutations: [original, duplicate, update] }),
  ).resolves.toMatchObject({
    cursor: 2,
    broadcastCursor: 2,
    results: [
      { status: "accepted", cursor: 1, revision: 1 },
      { status: "rejected", code: "duplicate_mutation_id" },
      { status: "accepted", cursor: 2, revision: 2 },
    ],
  });
  expect(exists).toHaveBeenCalledExactlyOnceWith(testBlobKey("second"));
});

it("resolves a concurrent retry after the first writer releases the blob lock", async () => {
  const { engine, upload, blobStorage, holdNextPreflight, sqlite } = await createTestEngine();
  const mutation = upsert("overlap");
  await upload(mutation.blobId, 10);
  const preflight = holdNextPreflight();
  const first = engine.entries.commit(author, { mutations: [mutation] });
  await preflight.started;
  const exists = vi.mocked(blobStorage.exists).mockRejectedValue(new Error("storage unavailable"));
  const retry = engine.entries.commit(author, { mutations: [mutation] });
  preflight.release();
  const [committed, replay] = await Promise.all([first, retry]);
  expect(replay).toEqual({ ...committed, broadcastCursor: null });
  expect(sqlite.cursorStore.currentCursor()).toBe(1);
  expect(exists).toHaveBeenCalledOnce();
});

it("rechecks the waiting session before replying to a retry", async () => {
  const runtime = createTestRuntime(100);
  const { engine, upload, blobStorage, holdNextPreflight } = await createTestEngine({ runtime });
  const mutation = upsert("overlap");
  await upload(mutation.blobId, 10);
  const preflight = holdNextPreflight();
  const first = engine.entries.commit(author, { mutations: [mutation] });
  await preflight.started;
  const retry = engine.entries.commit({ ...author, authExpiresAt: 200 }, { mutations: [mutation] });
  runtime.advanceTo(200);
  preflight.release();
  await Promise.all([
    expect(first).resolves.toMatchObject({ broadcastCursor: 1 }),
    expect(retry).rejects.toThrow("invalid_token"),
  ]);
  expect(blobStorage.exists).toHaveBeenCalledOnce();
});

it("keeps new siblings protected and preflights only their objects after waiting", async () => {
  const { engine, upload, blobStorage, holdNextPreflight } = await createTestEngine();
  const original = upsert("original");
  const sibling = upsert("sibling");
  for (const item of [original, sibling]) await upload(item.blobId, 10);
  const preflight = holdNextPreflight();
  const first = engine.entries.commit(author, { mutations: [original] });
  await preflight.started;
  const mixed = engine.entries.commit(author, { mutations: [original, sibling] });
  preflight.release();
  const [, result] = await Promise.all([first, mixed]);
  expect(result).toMatchObject({
    broadcastCursor: 2,
    results: [
      { status: "accepted", cursor: 1 },
      { status: "accepted", cursor: 2 },
    ],
  });
  expect(vi.mocked(blobStorage.exists).mock.calls).toEqual([
    [testBlobKey("original")],
    [testBlobKey("sibling")],
  ]);
});

it("replays a full batch in request order across SQLite query batches", async () => {
  const { engine, upload, blobStorage } = await createTestEngine();
  const blobId = testId("shared");
  await upload(blobId, 10);
  const mutations = Array.from({ length: 100 }, (_, i) => ({ ...upsert(`note-${i}`), blobId }));
  const first = await engine.entries.commit(author, { mutations });
  await engine.entries.commit(author, { mutations: [{ ...upsert("unrelated"), blobId }] });
  using exists = vi.spyOn(blobStorage, "exists");
  const replay = await engine.entries.commit(author, { mutations: mutations.toReversed() });
  expect(replay).toEqual({
    cursor: 100,
    broadcastCursor: null,
    results: first.results.toReversed(),
  });
  expect(exists).not.toHaveBeenCalled();
});

it("rechecks a replay after a concurrent edit during a sibling's preflight", async () => {
  const { engine, upload, holdNextPreflight } = await createTestEngine();
  const original = upsert("first", "note");
  const sibling = upsert("sibling");
  const update = upsert("second", "note", 1);
  for (const item of [original, sibling, update]) await upload(item.blobId, 10);
  await engine.entries.commit(author, { mutations: [original] });
  const preflight = holdNextPreflight();
  const pending = engine.entries.commit(author, { mutations: [original, sibling] });
  await preflight.started;
  try {
    await engine.entries.commit(author, { mutations: [update] });
  } finally {
    preflight.release();
  }
  await expect(pending).resolves.toMatchObject({
    cursor: 3,
    broadcastCursor: 3,
    results: [
      { status: "rejected", code: "stale_revision", expectedBaseRevision: 2 },
      { status: "accepted", cursor: 3 },
    ],
  });
});

it("checks a reused ID's object if an earlier write makes its future base current", async () => {
  const { engine, upload, blobStorage } = await createTestEngine();
  const original = upsert("first", "note");
  const update = upsert("second", "note", 1);
  for (const item of [original, update]) await upload(item.blobId, 10);
  await engine.entries.commit(author, { mutations: [original] });
  using exists = vi.spyOn(blobStorage, "exists");
  const future = { ...original, baseRevision: 2, blobId: testId("missing") };
  await expect(
    engine.entries.commit(author, { mutations: [update, future] }),
  ).resolves.toMatchObject({
    cursor: 2,
    broadcastCursor: 2,
    results: [
      { status: "accepted", cursor: 2 },
      { status: "rejected", code: "blob_not_found" },
    ],
  });
  expect(exists).toHaveBeenCalledWith(testBlobKey("missing"));
});
