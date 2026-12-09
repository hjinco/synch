import { useTestTimers } from "../../test-support/clock/timers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { SyncRealtimeError } from "../../realtime-contracts";
import type { LoopOptions } from "./helpers";
import { createAutoLoop, createRealtimeClient, observeSessions, beforeBlockedRead, seedSizeBlockedMutation } from "./helpers";
import { clearDirtyEntryByMutationId } from "../../test-support/entries";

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
  const onIdle = vi.fn();
  const onTerminalStop = vi.fn();
  const onStorageStatusChange = vi.fn();
  const onPresenceAvailabilityChanged = vi.fn();
  const onStorageQuotaExceeded = vi.fn();
  const autoLoop = createAutoLoop(store, {
    onPull,
    onPush,
    realtimeClient,
    onError,
    onIdle,
    onTerminalStop,
    onStorageStatusChange,
    onPresenceAvailabilityChanged,
    onStorageQuotaExceeded,
    ...overrides,
  });
  cleanups.push(async () => {
    autoLoop.stopAutoSync();
    await autoLoop.flushDebouncedPushAndWaitForInFlight();
    await store.close();
  });
  return {
    store, autoLoop, callbacks, sessions, onPull, onPush,
    onError, onIdle, onTerminalStop, onStorageStatusChange,
    onPresenceAvailabilityChanged, onStorageQuotaExceeded,
  };
}

function holdNextWrite(store: ReturnType<typeof createTestSyncStore>) {
  const saved = createDeferred<void>();
  const resume = createDeferred<void>();
  const write = store.transactEntries.bind(store);
  vi.spyOn(store, "transactEntries").mockImplementationOnce(async (reads, decide) => {
    const result = await write(reads, decide);
    saved.resolve();
    await resume.promise;
    return result;
  });
  return { saved: saved.promise, resume: () => resume.resolve() };
}

describe("SyncRuntime lifecycle", () => {
  it("keeps the store open when a pull starts shutdown and other callers join", async () => {
    const entered = createDeferred<void>();
    const finish = createDeferred<void>();
    const release = vi.fn(async () => {});
    let closing: Promise<void> | undefined;
    const { autoLoop } = createLoop({
      release,
      onPull: async () => {
        closing = autoLoop.dispose();
        entered.resolve();
        await finish.promise;
      },
    });
    await autoLoop.startAutoSync();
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

  it("waits for shared session work that starts shutdown from its own callback", async () => {
    const release = vi.fn(async () => {});
    const { autoLoop, sessions } = createLoop({ release });
    await autoLoop.startAutoSync();
    const entered = createDeferred<void>();
    const finish = createDeferred<void>();
    let shutdown: Promise<void> | undefined;
    sessions[0].detachLocalVault = async () => {
      shutdown = autoLoop.dispose();
      entered.resolve();
      await finish.promise;
    };
    const work = autoLoop.detachLocalVaultFromServer();
    await entered.promise;
    try {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(release).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await work;
      await shutdown;
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it("reports a live connection during manual sync and waits for the batch before idle", async () => {
    const events: string[] = [];
    const { autoLoop } = createLoop({
      onConnectionStateChange: (state) => events.push(state),
      onPull: async () => { events.push("pull"); },
      onPush: async () => {
        events.push("push");
      },
      onIdle: () => events.push("idle"),
    });

    const starting = autoLoop.startAutoSync();
    const syncing = autoLoop.syncNow();
    await starting;
    expect(await syncing).toBe(true);
    expect(events).toEqual(["connecting", "live", "pull", "push", "idle"]);
  });

  it("waits for connection initialization before completing manual sync", async () => {
    const enteredUnblock = createDeferred<void>();
    const finishUnblock = createDeferred<void>();
    const uploaded: string[] = [];
    const context = createLoop({
      shouldDeferSyncWork: () => true,
      onPush: async () => {
        for (const mutation of await context.store.listDirtyEntries()) {
          uploaded.push(mutation.entryId);
          await clearDirtyEntryByMutationId(context.store, mutation.mutationId);
        }
      },
    });
    await seedSizeBlockedMutation(context.store);
    beforeBlockedRead(context.store, async () => {
      enteredUnblock.resolve();
      await finishUnblock.promise;
    });
    const starting = context.autoLoop.startAutoSync();
    await enteredUnblock.promise;
    let syncSettled = false;
    const syncing = context.autoLoop.syncNow().then((result) => {
      syncSettled = true;
      return result;
    });
    try {
      // Let runnable work finish while initialization remains explicitly blocked.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(syncSettled).toBe(false);
    } finally {
      finishUnblock.resolve();
      await starting;
      await syncing;
    }
    expect(await syncing).toBe(true);
    expect(uploaded).toEqual(["entry-blocked"]);
    expect(await context.store.listDirtyEntries()).toEqual([]);
  });

  it.each(["initialization", "policy update"])(
    "keeps durable unblock notifications across reconnect during %s",
    async (phase) => {
      const uploaded: string[] = [];
      const context = createLoop({
        syncRetryBaseDelayMs: 10,
        onPush: async () => {
          for (const mutation of await context.store.listDirtyEntries()) {
            uploaded.push(mutation.entryId);
            await clearDirtyEntryByMutationId(context.store, mutation.mutationId);
          }
        },
      });
      if (phase === "policy update") await context.autoLoop.startAutoSync();
      await seedSizeBlockedMutation(context.store);
      const hold = holdNextWrite(context.store);
      const starting = phase === "initialization" ? context.autoLoop.startAutoSync() : Promise.resolve();
      if (phase === "policy update") {
        context.callbacks[0]!.onPolicyUpdated(
          { storageLimitBytes: 1_000, maxFileSizeBytes: 300 },
          { storageUsedBytes: 0, storageLimitBytes: 1_000 },
        );
      }
      await hold.saved;
      try {
        expect(await context.store.listDirtyEntries()).toHaveLength(1);
        context.callbacks[0]!.onClose({ code: 1006, reason: "connection lost" });
        const reconnected = context.autoLoop.resumeAutoSyncConnection();
        hold.resume();
        await Promise.all([starting, reconnected]);
        await context.autoLoop.resumeAutoSyncConnection();
        await vi.waitFor(() => expect(uploaded).toEqual(["entry-blocked"]));
        await context.autoLoop.flushDebouncedPushAndWaitForInFlight();
        expect(await context.store.listDirtyEntries()).toEqual([]);
        expect(context.sessions).toHaveLength(2);
      } finally {
        hold.resume();
        await starting;
      }
    },
  );

  it("queues a pull requested synchronously while a drain opens a replacement socket", async () => {
    useTestTimers();
    const events: string[] = [];
    let reconnecting = false;
    const context = createLoop({
      onConnectionStateChange(state) {
        if (reconnecting && state === "connecting") context.autoLoop.requestPull();
      },
      async onPull() {
        events.push("pull");
        await Promise.resolve();
        events.push("applied");
      },
      async onPush() {
        events.push("push");
      },
    });
    await context.autoLoop.startAutoSync();
    context.callbacks[0]!.onClose({ code: 1006, reason: "connection closed" });
    reconnecting = true;
    await context.autoLoop.syncNow();
    expect(events).toEqual(["pull", "applied", "push", "pull", "applied"]);
    expect(context.onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("joins the same handshake when a connecting callback requests a session", async () => {
    let joined: Promise<void> | undefined;
    const context = createLoop({
      onConnectionStateChange(state) {
        if (state === "connecting") joined = context.autoLoop.resumeAutoSyncConnection();
      },
    });
    await context.autoLoop.startAutoSync();
    await joined;
    expect(context.sessions).toHaveLength(1);
  });

  it.each(["error", "reconnecting"])(
    "does not apply the failed handshake's backoff to a restart from the %s callback",
    async (trigger) => {
      useTestTimers();
      const openSession = vi.fn(createRealtimeClient().openSession).mockRejectedValueOnce(new Error("offline"));
      let restarted: Promise<boolean> | undefined;
      function restart() {
        context.autoLoop.stopAutoSync();
        restarted = context.autoLoop.startAutoSync();
      }
      const context = createLoop({
        realtimeClient: { openSession },
        onError() {
          if (trigger === "error") restart();
        },
        onConnectionStateChange(state) {
          if (trigger === "reconnecting" && state === "reconnecting") restart();
        },
      });
      await context.autoLoop.startAutoSync();
      await restarted;
      expect(openSession).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["onError", "onRetryScheduled"] as const)(
    "keeps a failed pull's retry timer out of a restart from %s",
    async trigger => {
      useTestTimers();
      let restarted: Promise<boolean> | undefined;
      const { autoLoop, onPull } = createLoop({
        [trigger]() {
          autoLoop.stopAutoSync();
          restarted = autoLoop.startAutoSync();
        },
      });
      onPull.mockRejectedValueOnce(new Error("connection interrupted"));
      await autoLoop.startAutoSync();
      await autoLoop.syncNow();
      await expect(restarted).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      autoLoop.requestPull();
      await autoLoop.flushDebouncedPushAndWaitForInFlight();
      expect(onPull).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["manual sync", "resume"])("clears reconnect backoff on %s", async (mode) => {
    useTestTimers();
    const { autoLoop, callbacks, sessions } = createLoop();
    await autoLoop.startAutoSync();
    callbacks[0]!.onClose({ code: 1006, reason: "connection closed" });

    if (mode === "resume") await autoLoop.resumeAutoSyncConnection();
    else expect(await autoLoop.syncNow()).toBe(true);
    expect(sessions).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores events from a replaced connection", async () => {
    const onPresenceUpdated = vi.fn();
    const onPresenceCleared = vi.fn();
    const blockedRead = vi.fn(async () => {});
    const context = createLoop({ onPresenceUpdated, onPresenceCleared });
    beforeBlockedRead(context.store, blockedRead);
    const { autoLoop, callbacks, sessions } = context;
    await autoLoop.startAutoSync();
    callbacks[0]!.onClose({ code: 1006, reason: "connection lost" });
    await autoLoop.resumeAutoSyncConnection();
    vi.clearAllMocks();

    const previous = callbacks[0]!;
    const status = { storageUsedBytes: 100, storageLimitBytes: 200 };
    previous.onCursorAdvanced(10);
    previous.onStorageStatusUpdated(status);
    previous.onPolicyUpdated({ maxFileSizeBytes: 100, storageLimitBytes: 200 }, status);
    previous.onPresenceUpdated({
      presenceId: "old", entryId: "entry", userId: "user", displayName: "User",
      selection: { anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 0 } },
    });
    previous.onPresenceCleared("old");
    previous.onPresenceAvailabilityChanged(true);
    previous.onClose({ code: 1006, reason: "old connection closed" });
    previous.onError(new SyncRealtimeError("sync_paused", "old connection paused"));
    await autoLoop.flushDebouncedPushAndWaitForInFlight();

    expect(autoLoop.active()).toBe(true);
    expect(sessions[1]!.close).not.toHaveBeenCalled();
    expect(context.onPull).not.toHaveBeenCalled();
    expect(context.onStorageStatusChange).not.toHaveBeenCalled();
    expect(blockedRead).not.toHaveBeenCalled();
    expect(onPresenceUpdated).not.toHaveBeenCalled();
    expect(onPresenceCleared).not.toHaveBeenCalled();
    expect(context.onPresenceAvailabilityChanged).not.toHaveBeenCalled();
    expect(context.onError).not.toHaveBeenCalled();
    expect(context.onTerminalStop).not.toHaveBeenCalled();
  });

  it("drains work requested by a new run after the previous pull finishes", async () => {
    const pulled = createDeferred<void>();
    const onPull = vi.fn(async () => {}).mockImplementationOnce(() => pulled.promise);
    const { autoLoop, sessions, onPush } = createLoop({ onPull });
    await autoLoop.startAutoSync();
    const oldSync = autoLoop.syncNow();
    await vi.waitFor(() => expect(onPull).toHaveBeenCalledTimes(1));
    autoLoop.stopAutoSync();
    await autoLoop.startAutoSync();
    const newSync = autoLoop.syncNow();
    pulled.resolve();

    expect(await oldSync).toBe(false);
    expect(await newSync).toBe(true);
    expect(onPull).toHaveBeenCalledTimes(2);
    expect(onPull).toHaveBeenLastCalledWith(sessions[1]);
    expect(onPush).toHaveBeenCalledExactlyOnceWith(sessions[1]);
  });

  it("invalidates callbacks before closing a replaced session", async () => {
    const { autoLoop, sessions, callbacks, onTerminalStop } = createLoop();
    await autoLoop.startAutoSync();
    sessions[0]!.close = vi.fn(() => {
      callbacks[0]!.onClose({ code: 1013, reason: "sync paused for repair" });
    });
    callbacks[0]!.onClose({ code: 1006, reason: "connection lost" });
    await autoLoop.resumeAutoSyncConnection();

    expect(autoLoop.active()).toBe(true);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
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

    expect(autoLoop.active()).toBe(true);
    expect(context.onError).not.toHaveBeenCalled();
    expect(context.onTerminalStop).not.toHaveBeenCalled();
    expect(context.onStorageQuotaExceeded).not.toHaveBeenCalled();
  });
});
