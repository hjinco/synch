import { describe, expect } from "bun:test";
import { syncOnce } from "./sync-session";
import { createVaultAdapter } from "../support/scenarios/pull";
import { it } from "../support/memory/store-test";
import { queueMutation } from "../support/fixtures/sync";
import { createPushSession } from "../support/scenarios/operations";

describe("Push drain: batching", () => {
  it("rejects unsafe JS cursors and accepts a reordered replay", async ({ store }) => {
    for (const [createdAt, id] of ["first", "second"].entries()) {
      await queueMutation(store, {
        entryId: id,
        mutationId: id,
        path: id + ".md",
        op: "delete",
        baseRevision: createdAt + 1,
        blobId: null,
        hash: null,
        createdAt,
      });
    }
    const before = await store.listDirtyEntries();
    let cursor = Number.MAX_SAFE_INTEGER + 1;
    const session = createPushSession(
      async () => {
        throw new Error("Expected a batch");
      },
      async (mutations) => {
        const results = mutations.map(({ mutationId, entryId, baseRevision }, i) => ({
          status: "accepted" as const,
          mutationId,
          entryId,
          revision: baseRevision + 1,
          cursor: i + 1,
        }));
        results[1].cursor = cursor;
        return { cursor: 2, results: results.reverse() };
      },
    );
    const { runtime, errors } = await syncOnce(store, createVaultAdapter(), {}, session);
    expect(errors[0]).toMatchObject({
      message: expect.stringContaining("Invalid accepted push cursor"),
    });
    expect(await store.listDirtyEntries()).toEqual(before);
    expect(await store.getCursor()).toBe(0);
    cursor = 2;
    errors.length = 0;
    await runtime.syncNow();
    expect(errors).toEqual([]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(2);
  });
});
