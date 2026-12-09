import { describe, expect } from "vitest";
import { syncOnce } from "./sync-session";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { createDeferred } from "../../test-support/clock/deferred";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { queueMutation } from "../../test-support/fixtures/sync";
import { createPushService, createPushSession, staleRevision } from "./helpers";

describe("Push drain: batching", () => {
  it("rejects unsafe JS cursors and accepts a reordered replay", async ({ store }) => {
    for (const [createdAt, id] of ["first", "second"].entries()) {
      await queueMutation(store, {
        entryId: id, mutationId: id, path: id + ".md", op: "delete", baseRevision: createdAt + 1,
        blobId: null, hash: null, createdAt,
      });
    }
    const before = await store.listDirtyEntries();
    let cursor = Number.MAX_SAFE_INTEGER + 1;
    const session = createPushSession(
      async () => { throw new Error("Expected a batch"); },
      async mutations => {
        const results = mutations.map(({ mutationId, entryId, baseRevision }, i) => ({
          status: "accepted" as const, mutationId, entryId, revision: baseRevision + 1, cursor: i + 1,
        }));
        results[1].cursor = cursor;
        return { cursor: 2, results: results.reverse() };
      },
    );
    const { runtime, errors } = await syncOnce(store, createVaultAdapter(), {}, session);
    expect(errors[0]).toMatchObject({ message: expect.stringContaining("Invalid accepted push cursor") });
    expect(await store.listDirtyEntries()).toEqual(before);
    expect(await store.getCursor()).toBe(0);
    cursor = 2;
    errors.length = 0;
    await runtime.syncNow();
    expect(errors).toEqual([]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(2);
  });

  it("keeps crypto context scoped to each overlapping push call", async () => {
    const firstStore = createTestSyncStore();
    const secondStore = createTestSyncStore();
    for (const [store, id] of [[firstStore, "first"], [secondStore, "second"]] as const) {
      await queueMutation(store, {
        mutationId: id, entryId: id, op: "delete", baseRevision: 1,
        blobId: null, hash: null, path: id + ".md",
      });
    }

    let currentStore = firstStore;
    const firstCommit = createDeferred<void>();
    const started = createDeferred<void>();
    const firstSession = createPushSession(async () => {
      started.resolve();
      await firstCommit.promise;
      throw staleRevision(0, 1);
    });
    const secondSession = createPushSession(async () => {
      throw staleRevision(0, 1);
    });
    const service = createPushService(firstStore, { getSyncStore: () => currentStore });

    const firstPush = service.pushNow(firstSession);
    await started.promise;
    currentStore = secondStore;
    await service.pushNow(secondSession);

    firstCommit.resolve();
    await firstPush;
    expect(await firstStore.listDirtyEntries()).toEqual([]);
    expect(await secondStore.listDirtyEntries()).toEqual([]);

    await firstStore.close();
    await secondStore.close();
  });
});
