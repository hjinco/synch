import { describe, expect, vi } from "bun:test";
import { createDeferred } from "../../support/clock/deferred";
import { SyncRealtimeError } from "../../../src/transport/realtime/contracts";
import { createRealtimeClient, it } from "./helpers";

describe("SyncRuntime lifecycle", () => {
  it("keeps the store open when a pull starts shutdown and other callers join", async ({
    store,
    sync,
  }) => {
    const entered = createDeferred<void>();
    const finish = createDeferred<void>();
    const release = vi.fn(async () => {});
    let closing!: Promise<void>;
    const autoLoop = await sync.create({ release });
    await autoLoop.startAutoSync();
    const cursor = store.getCursor.bind(store);
    vi.spyOn(store, "getCursor").mockImplementationOnce(async () => {
      closing = autoLoop.dispose();
      entered.resolve();
      await finish.promise;
      return cursor();
    });
    const syncing = autoLoop.syncNow();
    await entered.promise;
    const waits = [autoLoop.drain(), autoLoop.drain()];
    try {
      expect(autoLoop.dispose()).toBe(closing);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(release).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await Promise.all([...waits, closing]);
    }
    expect(await syncing).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
  });

  it("rejects a pending detach when its peer triggers shutdown", async ({ sync }) => {
    const release = vi.fn(async () => {});
    const autoLoop = await sync.create({ release });
    await autoLoop.startAutoSync();
    let shutdown: Promise<void> | undefined;
    sync.sessions[0].detachLocalVault = async () => {
      shutdown = autoLoop.dispose();
    };
    await expect(autoLoop.detachLocalVaultFromServer()).rejects.toThrow("websocket closed");
    await shutdown;
    expect(release).toHaveBeenCalledOnce();
  });

  it("keeps a replacement session live when reading the previous handshake error restarts sync", async ({
    sync,
  }) => {
    const failure = new SyncRealtimeError("sync_paused", "old session paused");
    const openSession = vi.fn(createRealtimeClient().openSession).mockRejectedValueOnce(failure);
    const onTerminalStop = vi.fn();
    const autoLoop = await sync.create({ realtimeClient: { openSession }, onTerminalStop });
    let restarted: Promise<boolean> | undefined;
    Object.defineProperty(failure, "code", {
      get() {
        if (!restarted) {
          autoLoop.stopAutoSync();
          restarted = autoLoop.startAutoSync();
        }
        return "sync_paused";
      },
    });
    await autoLoop.startAutoSync();
    await expect(restarted).resolves.toBe(true);
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(onTerminalStop).not.toHaveBeenCalled();
  });

  it("does not repeat a terminal notification when a stopped request rejects", async ({ sync }) => {
    const pulled = createDeferred<never>();
    const started = createDeferred();
    const onPull = vi.fn(() => {
      started.resolve();
      return pulled.promise;
    });
    const onTerminalStop = vi.fn();
    const onError = vi.fn();
    const autoLoop = await sync.create({ onTerminalStop, onError });
    await autoLoop.startAutoSync();
    sync.sessions[0]!.listEntryStates = onPull;
    const pending = autoLoop.syncNow();
    await started.promise;
    expect(onPull).toHaveBeenCalledTimes(1);
    const error = new SyncRealtimeError("sync_paused", "paused for repair");
    sync.callbacks[0]!.onError(error);
    pulled.reject(error);

    expect(await pending).toBe(false);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
  });
});
