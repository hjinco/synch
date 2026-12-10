import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { SyncRealtimeError } from "../../remote/realtime/contracts";
import type { LoopOptions } from "./helpers";
import { createAutoLoop, createRealtimeClient, observeSessions } from "./helpers";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function createLoop(overrides: LoopOptions = {}) {
  const store = createTestSyncStore();
  const { callbacks, sessions, realtimeClient } = observeSessions();
  const onPull = vi.fn(async () => {});
  const onPush = vi.fn(async () => {});
  const onError = vi.fn();
  const onTerminalStop = vi.fn();
  const onStorageQuotaExceeded = vi.fn();
  const autoLoop = createAutoLoop(store, {
    onPull,
    onPush,
    realtimeClient,
    onError,
    onTerminalStop,
    onStorageQuotaExceeded,
    ...overrides,
  });
  cleanups.push(async () => {
    autoLoop.stopAutoSync();
    await autoLoop.flushDebouncedPushAndWaitForInFlight();
    await store.close();
  });
  return {
    store, autoLoop, callbacks, sessions, onPull,
    onError, onTerminalStop, onStorageQuotaExceeded,
  };
}

describe("SyncRuntime lifecycle", () => {
  it("keeps the store open when a pull starts shutdown and other callers join", async () => {
    const entered = createDeferred<void>();
    const finish = createDeferred<void>();
    const release = vi.fn(async () => {});
    let closing: Promise<void> | undefined;
    const { autoLoop, store } = createLoop({ release });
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
    const waits = [autoLoop.flushDebouncedPushAndWaitForInFlight(), autoLoop.flushDebouncedPushAndWaitForInFlight()];
    try {
      expect(autoLoop.dispose()).toBe(closing);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(release).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await Promise.all([...waits, closing]);
    }
    expect(await syncing).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
  });

  it("rejects a pending detach when its peer triggers shutdown", async () => {
    const release = vi.fn(async () => {});
    const { autoLoop, sessions } = createLoop({ release });
    await autoLoop.startAutoSync();
    let shutdown: Promise<void> | undefined;
    sessions[0].detachLocalVault = async () => {
      shutdown = autoLoop.dispose();
    };
    await expect(autoLoop.detachLocalVaultFromServer()).rejects.toThrow("websocket closed");
    await shutdown;
    expect(release).toHaveBeenCalledOnce();
  });

  it("keeps a replacement session live when reading the previous handshake error restarts sync", async () => {
    const failure = new SyncRealtimeError("sync_paused", "old session paused");
    const openSession = vi.fn(createRealtimeClient().openSession).mockRejectedValueOnce(failure);
    const { autoLoop, onTerminalStop } = createLoop({ realtimeClient: { openSession } });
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

  it("does not repeat a terminal notification when a stopped request rejects", async () => {
    const pulled = createDeferred<void>();
    const onPull = vi.fn(() => pulled.promise);
    const { autoLoop, callbacks, onTerminalStop, onError } = createLoop({ onPull });
    await autoLoop.startAutoSync();
    const sync = autoLoop.syncNow();
    await vi.waitFor(() => expect(onPull).toHaveBeenCalledTimes(1));
    const error = new SyncRealtimeError("sync_paused", "paused for repair");
    callbacks[0]!.onError(error);
    pulled.reject(error);

    expect(await sync).toBe(false);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
  });

  it("ignores a terminal JS rejection from a push before restart", async () => {
    const pushed = createDeferred<void>();
    const onPush = vi.fn(() => pushed.promise);
    const context = createLoop({ onPush });
    const { autoLoop } = context;
    await autoLoop.startAutoSync();
    const sync = autoLoop.syncNow();
    await vi.waitFor(() => expect(onPush).toHaveBeenCalledTimes(1));
    autoLoop.stopAutoSync();
    await autoLoop.startAutoSync();

    pushed.reject(new SyncRealtimeError("sync_paused", "old run paused"));
    expect(await sync).toBe(false);

    autoLoop.notifyLocalChange();
    expect(autoLoop.hasInFlightSyncWork()).toBe(true);
    expect(context.onError).not.toHaveBeenCalled();
    expect(context.onTerminalStop).not.toHaveBeenCalled();
    expect(context.onStorageQuotaExceeded).not.toHaveBeenCalled();
  });
});
