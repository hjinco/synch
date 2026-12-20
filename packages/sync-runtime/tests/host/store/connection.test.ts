import { createDeferred } from "../../support/clock/deferred";
import { describe, expect, it, vi } from "bun:test";
import { SyncRuntime } from "@synch/sync-runtime";
import { createTestSyncStore } from "@synch/sync-runtime/testing";
import { testPlatform } from "../../support/platform";

describe("vault attachment", () => {
  it("reserves the first binding and preserves the local ID and cursor on reopen", async () => {
    const runtime = new SyncRuntime(testPlatform());
    const store = createTestSyncStore(undefined, null);
    const close = vi.spyOn(store, "close");
    const first = runtime.attachVault(store, "  remote-a  ");
    const competing = runtime.attachVault(store, "remote-b");
    await expect(competing).rejects.toThrow("different remote vault");
    const id = await first;
    expect(id).toBeTruthy();
    await store.setCursor(42);
    expect(await runtime.attachVault(store, "remote-a")).toBe(id);
    expect(await runtime.readLocalVaultId()).toBe(id);
    expect(await store.readSyncConnection()).toEqual({
      localVaultId: id,
      remoteVaultId: "remote-a",
      lastPulledCursor: 42,
    });
    expect(close).not.toHaveBeenCalled();
    await runtime.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves the write error, releases the failed handle and allows retry", async () => {
    const runtime = new SyncRuntime(testPlatform());
    const store = createTestSyncStore(undefined, null);
    const failure = new Error("write failed");
    vi.spyOn(store, "writeSyncConnection").mockRejectedValueOnce(failure);
    const close = vi.spyOn(store, "close").mockRejectedValueOnce(new Error("close failed"));
    await expect(runtime.attachVault(store, "remote-a")).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
    expect(runtime.hasStore()).toBe(false);
    const next = createTestSyncStore(undefined, null);
    await expect(runtime.attachVault(next, "remote-b")).resolves.toBe(
      await next.readLocalVaultId(),
    );
    await runtime.dispose();
  });

  it("hands the store to a queued caller when the first binding fails", async () => {
    const runtime = new SyncRuntime(testPlatform());
    const store = createTestSyncStore(undefined, null);
    const close = vi.spyOn(store, "close");
    vi.spyOn(store, "writeSyncConnection").mockRejectedValueOnce(new Error("write failed"));
    const first = runtime.attachVault(store, "remote-a");
    const next = runtime.attachVault(store, "remote-b");
    await expect(first).rejects.toThrow("write failed");
    await expect(next).resolves.toBe(await store.readLocalVaultId());
    expect(close).not.toHaveBeenCalled();
    await runtime.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not persist a binding cancelled while reading the local ID", async () => {
    const runtime = new SyncRuntime(testPlatform());
    const store = createTestSyncStore(undefined, null);
    const controller = new AbortController();
    vi.spyOn(store, "readLocalVaultId").mockImplementationOnce(async () => {
      controller.abort();
      return "local";
    });
    await expect(runtime.attachVault(store, "remote", controller.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(await store.readSyncConnection()).toBeNull();
    expect(runtime.hasStore()).toBe(false);
    await runtime.dispose();
  });

  it("rejects malformed remote IDs without closing the active store", async () => {
    const runtime = new SyncRuntime(testPlatform());
    const store = createTestSyncStore();
    const close = vi.spyOn(store, "close");
    await runtime.attachVault(store, "vault-1");
    await expect(runtime.attachVault(store, "\ud800")).rejects.toThrow("Invalid Unicode");
    expect(close).not.toHaveBeenCalled();
    await runtime.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  it("never exposes a store whose initial progress read failed", async () => {
    const runtime = new SyncRuntime(testPlatform());
    const store = createTestSyncStore();
    const close = vi.spyOn(store, "close");
    vi.spyOn(store, "countSyncProgress").mockRejectedValueOnce(new Error("counts failed"));
    await expect(runtime.attachVault(store, "vault-1")).rejects.toThrow("counts failed");
    expect(runtime.hasStore()).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    await runtime.dispose();
  });

  it.each(["abort", "close", "dispose"] as const)(
    "discards late progress after %s",
    async (action) => {
      const publish = vi.fn();
      const runtime = new SyncRuntime(testPlatform({ setSyncProgress: publish }));
      const store = createTestSyncStore();
      const close = vi.spyOn(store, "close");
      const controller = new AbortController();
      const reading = createDeferred();
      const resume = createDeferred();
      const counts = await store.countSyncProgress();
      vi.spyOn(store, "countSyncProgress").mockImplementationOnce(async () => {
        reading.resolve();
        await resume.promise;
        return counts;
      });
      const pending = runtime.attachVault(store, "vault-1", controller.signal);
      await reading.promise;
      expect(runtime.hasStore()).toBe(false);
      if (action === "abort") controller.abort();
      if (action === "close") await runtime.closeStore();
      const disposing = action === "dispose" ? runtime.dispose() : undefined;
      resume.resolve();
      await expect(pending).rejects.toThrow();
      await disposing;
      expect(runtime.hasStore()).toBe(false);
      expect(publish).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      await runtime.dispose();
    },
  );
});
