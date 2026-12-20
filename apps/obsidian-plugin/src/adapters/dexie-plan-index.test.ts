import { checkPlanIndex, checkPlanScan } from "@synch/sync-runtime/testing/integration";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import { openTestStore } from "./__tests__/dexie-store";
import { SyncDexieDatabase, syncStoreDbName } from "./dexie-store/database";

describe("DexieSyncStore", () => {
  it("scopes temporary Wasm block lookups to one scan and removes abandoned plans", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    onTestFinished(() => db.close());
    await db.planObjects.bulkAdd([
      { plan: "abandoned", id: "", expiresAt: 1 },
      { plan: "abandoned:pages", id: "old-page", records: new Uint8Array([1]) },
      { plan: "abandoned", id: "old-block", fingerprint: "previous", verified: true },
    ]);
    const withIndex = store.withPlanIndex?.bind(store);
    if (!withIndex) throw new Error("Missing disk index");
    await withIndex(async (index) => {
      await checkPlanIndex(index);
      await withIndex(async (separate) => {
        expect(await separate.isEmpty()).toBe(true);
        await checkPlanScan(separate);
        expect(await index.isEmpty()).toBe(false);
      });
    });
    expect(await db.planObjects.count()).toBe(0);
    const closed = await withIndex(async (index) => index);
    await expect(closed.find("stale")).rejects.toThrow("Expired plan");
    await expect(
      withIndex(async (index) => {
        await index.reserve([{ id: "page" }]);
        throw new Error("cancelled");
      }),
    ).rejects.toThrow("cancelled");
    expect(await db.planObjects.count()).toBe(0);
  });

  it("keeps a read-only reuse scan live across cleanup but expires an idle handle", async () => {
    const store = await openTestStore();
    const withIndex = store.withPlanIndex?.bind(store);
    if (!withIndex) throw new Error("Missing disk index");
    let time = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => time);
    onTestFinished(() => {
      now.mockRestore();
    });
    const hour = 60 * 60 * 1000;
    const block = { id: "verified", fingerprint: "existing", verified: true };
    await withIndex(async (active) => {
      await active.reserve([block]);
      await withIndex(async (idle) => {
        for (let i = 0; i < 25; i++) {
          time += hour;
          expect(await active.find(block.fingerprint)).toEqual(block);
        }
        await withIndex(async (next) => {
          expect(await next.isEmpty()).toBe(true);
        });
        await expect(idle.isEmpty()).rejects.toThrow("Expired plan index");
        expect(await active.find(block.fingerprint)).toEqual(block);
        await active.reserve([{ id: "new-manifest" }]);
      });
    });
  });
});
