import { checkPriorPlan } from "@synch/sync-runtime/testing/integration";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import Dexie from "dexie/dist/dexie.mjs";
import { openTestStore } from "./__tests__/dexie-store";
import { SyncDexieDatabase, syncStoreDbName } from "./dexie-store/database";

describe("DexieSyncStore", () => {
  it("reuses a late block across nine prior pages and discards the Wasm scratch", async () => {
    const store = await openTestStore();
    const scratch = await store.openPlanScratch!();
    const remember = vi.spyOn(scratch, "rememberPage");
    const load = vi.spyOn(scratch, "loadPage");
    await checkPriorPlan(scratch);
    expect(remember).toHaveBeenCalledTimes(9);
    expect(load).toHaveBeenCalledTimes(9);
    await expect(scratch.loadPage(remember.mock.calls[0]![0])).rejects.toThrow("Expired plan");
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    onTestFinished(() => db.close());
    expect(await db.planObjects.count()).toBe(0);
  }, 30_000);

  it("cleans up failed Wasm plans without discarding a concurrent scan", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    onTestFinished(() => db.close());
    const active = await store.openPlanScratch!();
    await active.rememberPage("page", new Uint8Array([1]));
    const failed = await store.openPlanScratch!();
    vi.spyOn(failed, "loadPage").mockRejectedValueOnce(new Error("interrupted"));
    await expect(checkPriorPlan(failed)).rejects.toThrow("interrupted");
    await expect.poll(() => db.planObjects.count()).toBe(2);
    expect(await active.loadPage("page")).toEqual(new Uint8Array([1]));
    await active.close();
    expect(await db.planObjects.count()).toBe(0);
  });

  it("unwraps scratch quota failures while preserving mixed bulk failures", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    onTestFinished(() => db.close());
    const { openPlanScratch } = await import("./dexie-store/plan-index");
    const scratch = await openPlanScratch(db);
    const quota = new DOMException("full", "QuotaExceededError");
    const mixed = new Dexie.BulkError("mixed", { 0: quota, 1: new Error("conflict") });
    const insert = vi.spyOn(db.planObjects, "bulkAdd");
    insert.mockRejectedValueOnce(new Dexie.BulkError("full", { 0: quota }));
    await expect(scratch.reserve([{ id: "first" }])).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    insert.mockRejectedValueOnce(mixed);
    await expect(scratch.reserve([{ id: "next" }])).rejects.toMatchObject({ name: "BulkError" });
    await scratch.close();
  });
});
