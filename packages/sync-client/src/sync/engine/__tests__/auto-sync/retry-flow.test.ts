import { useTestTimers } from "../../../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { ApiRequestError } from "../../../../http/request";
import { createTestSyncStore } from "../../../../test-support/memory/in-memory-sync-store";
import { SyncBlobDownloadError, SyncBlobUploadError } from "../../../remote/blob-client";
import {
  SyncRealtimeConnectionError,
  SyncRealtimeError,
  type SyncRealtimeCallbacks,
} from "../../../remote/realtime-client";
import {
  createAutoLoop,
  createPushResult,
  createRealtimeClient,
  it,
} from "./helpers";

describe("SyncAutoLoop retry flow", () => {
  it("keeps an active realtime session open when resuming", async ({ sync }) => {
    const autoLoop = sync.create();

    await autoLoop.start();

    expect(sync.callbacks).toHaveLength(1);

    await autoLoop.resumeConnection();

    expect(sync.callbacks).toHaveLength(1);
    expect(sync.closed).not.toHaveBeenCalled();
  });

  it("resumes immediately while waiting for reconnect backoff", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ reconnectDelayMs: 1_000 });

    await autoLoop.start();
    expect(sync.callbacks).toHaveLength(1);

    sync.callbacks[0]?.onClose({ code: 1006, reason: "connection closed" });
    await autoLoop.resumeConnection();

    expect(sync.callbacks).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(sync.callbacks).toHaveLength(2);
  });

  it("does not open a realtime session when stopped resume is requested", async () => {
    const openSession = vi.fn(async () => {
      throw new Error("should not open");
    });
    const autoLoop = createAutoLoop(null, { realtimeClient: { openSession } });

    await autoLoop.resumeConnection();

    expect(openSession).not.toHaveBeenCalled();
  });

  it("opens a new realtime session after the active socket closes", async ({ sync }) => {
    useTestTimers();

    const states: string[] = [];

    const autoLoop = sync.create({
      reconnectDelayMs: 1_000,
      onConnectionStateChange(state) {
        states.push(state);
      },
    });

    await autoLoop.start();
    expect(sync.callbacks).toHaveLength(1);

    sync.callbacks[0]?.onClose({ code: 1006, reason: "connection closed" });
    expect(states).toContain("reconnecting");

    await vi.advanceTimersByTimeAsync(999);
    expect(sync.callbacks).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sync.callbacks).toHaveLength(2);
    expect(states[states.length - 1]).toBe("live");
  });

  it("stops instead of reconnecting when the active remote vault becomes unavailable", async ({ sync }) => {
    useTestTimers();

    const onRemoteVaultUnavailable = vi.fn();
    const autoLoop = sync.create({ reconnectDelayMs: 1_000, onRemoteVaultUnavailable });

    await autoLoop.start();

    sync.callbacks[0]?.onClose({ code: 4403, reason: "vault deleted" });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sync.callbacks).toHaveLength(1);
    expect(onRemoteVaultUnavailable).toHaveBeenCalledTimes(1);
    expect(onRemoteVaultUnavailable.mock.calls[0]?.[0]).toMatchObject({
      remoteVaultId: "vault-1",
      reason: "not_found",
    });
  });

  it("reconnects when a non-unavailable close reason mentions the local vault", async ({ sync }) => {
    useTestTimers();

    const onRemoteVaultUnavailable = vi.fn();
    const autoLoop = sync.create({ reconnectDelayMs: 1_000, onRemoteVaultUnavailable });

    await autoLoop.start();

    sync.callbacks[0]?.onClose({
      code: 0,
      reason: "connection replaced by a newer sync session for this local vault",
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sync.callbacks).toHaveLength(2);
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
  });

  it.each([1013, 4403])(
    "retains the vault and stops reconnecting after a repair pause (%i)",
    async (code) => {
      useTestTimers();

      const store = createTestSyncStore();
      const callbacks: SyncRealtimeCallbacks[] = [];
      const onRemoteVaultUnavailable = vi.fn();
      const onTerminalStop = vi.fn();
      const autoLoop = createAutoLoop(store, {
        realtimeClient: createRealtimeClient((nextCallbacks) => {
          callbacks.push(nextCallbacks);
        }),
        reconnectDelayMs: 1_000,
        onRemoteVaultUnavailable,
        onTerminalStop,
      });

      await autoLoop.start();

      callbacks[0]?.onClose({ code, reason: "sync paused for vault repair" });
      await vi.advanceTimersByTimeAsync(300_000);

      expect(callbacks).toHaveLength(1);
      expect(autoLoop.isActive()).toBe(false);
      expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({
        type: "sync_paused",
        error: expect.any(Error),
      });

      // An explicit restart is still possible after the operator resumes the vault.
      await autoLoop.start();
      expect(callbacks).toHaveLength(2);
      expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();

      autoLoop.stop();
      await store.close();
    },
  );

  it("reconnects without reporting a realtime connection error", async ({ sync }) => {
    useTestTimers();

    const onError = vi.fn();
    const states: string[] = [];
    const autoLoop = sync.create({
      reconnectDelayMs: 1_000,
      onError,
      onConnectionStateChange(state) {
        states.push(state);
      },
    });

    await autoLoop.start();

    sync.callbacks[0]?.onError(new SyncRealtimeConnectionError("sync websocket connection failed"));
    sync.callbacks[0]?.onClose({ code: 1006, reason: "connection closed" });

    expect(onError).not.toHaveBeenCalled();
    expect(states).toContain("reconnecting");

    await vi.advanceTimersByTimeAsync(1_000);

    expect(sync.callbacks).toHaveLength(2);
  });

  it("keeps realtime request closures out of user-visible error reporting", async ({ sync }) => {
    useTestTimers();
    const pushPendingMutations = vi
      .fn()
      .mockRejectedValueOnce(
        new SyncRealtimeConnectionError("sync websocket closed before the request completed"),
      )
      .mockResolvedValue(createPushResult());
    const onError = vi.fn();
    const autoLoop = sync.create({
      pushPendingMutations,
      pushDebounceMs: 100,
      syncRetryBaseDelayMs: 1_000,
      syncRetryMaxDelayMs: 1_000,
      onError,
    });

    await autoLoop.start();
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(pushPendingMutations).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(pushPendingMutations).toHaveBeenCalledTimes(2);
  });

  it("retries a failed auto push with backoff", async ({ sync }) => {
    useTestTimers();
    const pushPendingMutations = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(createPushResult());

    const onError = vi.fn();
    const onIdle = vi.fn();
    const autoLoop = sync.create({
      pushPendingMutations,
      pushDebounceMs: 100,
      syncRetryBaseDelayMs: 1_000,
      syncRetryMaxDelayMs: 1_000,
      onError,
      onIdle,
    });

    await autoLoop.start();
    onIdle.mockClear();
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(pushPendingMutations).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(999);

    expect(pushPendingMutations).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);

    expect(pushPendingMutations).toHaveBeenCalledTimes(2);
    expect(sync.pullOnce).toHaveBeenCalledTimes(0);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("keeps pending remote changes queued when realtime reconnect blocks sync", async ({ sync }) => {
    useTestTimers();

    const openSession = vi.fn(sync.realtimeClient.openSession)
      .mockRejectedValue(new Error("offline"));
    const autoLoop = sync.create({
      realtimeClient: { openSession },
      pushDebounceMs: 100,
      reconnectDelayMs: 3_000,
    });

    await autoLoop.start();
    autoLoop.requestPull();
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(sync.pushPendingMutations).toHaveBeenCalledTimes(0);
    expect(sync.pullOnce).toHaveBeenCalledTimes(0);
    openSession.mockImplementation(sync.realtimeClient.openSession);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(sync.pullOnce).toHaveBeenCalledTimes(1);
    expect(sync.pushPendingMutations).toHaveBeenCalledTimes(1);
  });

  it("retries only pull when pull fails after a successful push", async ({ sync }) => {
    useTestTimers();
    const pushPendingMutations = vi.fn(async () => createPushResult({ shouldPullAfterPush: true }));
    const pullOnce = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    const autoLoop = sync.create({
      pushPendingMutations,
      pullOnce,
      pushDebounceMs: 100,
      syncRetryBaseDelayMs: 1_000,
      syncRetryMaxDelayMs: 1_000,
    });

    await autoLoop.start();
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(pushPendingMutations).toHaveBeenCalledTimes(1);
    expect(pullOnce).toHaveBeenCalledTimes(1);
    expect(pullOnce).toHaveBeenLastCalledWith(expect.objectContaining({ serverCursor: 0 }));

    await vi.advanceTimersByTimeAsync(1_000);

    expect(pushPendingMutations).toHaveBeenCalledTimes(1);
    expect(pullOnce).toHaveBeenCalledTimes(2);
    expect(pullOnce).toHaveBeenLastCalledWith(expect.objectContaining({ serverCursor: 0 }));
  });

  it("pulls before retrying a push deferred by a stale revision", async ({ sync }) => {
    useTestTimers();
    const calls: string[] = [];
    const pushPendingMutations = vi
      .fn()
      .mockImplementationOnce(async () => {
        calls.push("push:stale");
        return createPushResult({
          cursor: 0,
          mutationsPushed: 0,
          mutationsRequeued: 1,
          filesCreatedOrUpdated: 0,
          shouldPullAfterPush: true,
          hasMore: true,
        });
      })
      .mockImplementationOnce(async () => {
        calls.push("push:retry");
        return createPushResult({
          cursor: 2,
          mutationsPushed: 1,
          filesCreatedOrUpdated: 1,
          shouldPullAfterPush: false,
          hasMore: false,
        });
      });
    const pullOnce = vi.fn(async () => {
      calls.push("pull");
    });
    const onIdle = vi.fn();
    const autoLoop = sync.create({ pushPendingMutations, pullOnce, pushDebounceMs: 100, onIdle });

    await autoLoop.start();
    onIdle.mockClear();
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(calls).toEqual(["push:stale", "pull", "push:retry"]);
    expect(pushPendingMutations).toHaveBeenCalledTimes(2);
    expect(pullOnce).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });
});

describe("server pause terminal handling", () => {
  const errors = [
    new ApiRequestError(503, "sync_paused", "paused"),
    new ApiRequestError(403, "forbidden", "vault sync is temporarily paused for repair"),
    new SyncRealtimeError("sync_paused", "paused"),
  ];

  it.each(errors)("stops token retries for %s", async (error) => {
    useTestTimers();
    const store = createTestSyncStore();
    const getSyncToken = vi.fn(async () => {
      throw error;
    });
    const onTerminalStop = vi.fn();
    const onRemoteVaultUnavailable = vi.fn();
    const autoLoop = createAutoLoop(store, {
      getSyncToken,
      pullOnce: vi.fn(),
      onTerminalStop,
      onRemoteVaultUnavailable,
    });
    await autoLoop.start();
    await vi.advanceTimersByTimeAsync(300_000);
    await autoLoop.resumeConnection();
    expect(getSyncToken).toHaveBeenCalledTimes(1);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
    expect(autoLoop.isActive()).toBe(false);
    await store.close();
  });

  it("stops pending work on a session error and only notifies once when close follows", async ({ sync }) => {
    useTestTimers();
    const callbacks: SyncRealtimeCallbacks[] = [];

    const onTerminalStop = vi.fn();
    const onError = vi.fn();
    const autoLoop = sync.create({
      pullOnce: vi.fn(),
      realtimeClient: createRealtimeClient((next) => callbacks.push(next)),
      onTerminalStop,
      onError,
    });
    await autoLoop.start();
    autoLoop.notifyLocalChange();
    callbacks[0].onError(new SyncRealtimeError("sync_paused", "paused"));
    callbacks[0].onClose({ code: 1013, reason: "sync paused for vault repair" });
    autoLoop.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(callbacks).toHaveLength(1);
    expect(sync.pushPendingMutations).not.toHaveBeenCalled();
    expect(onTerminalStop).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each(["push", "pull"])("does not retry %s after a server pause", async (direction) => {
    useTestTimers();
    const store = createTestSyncStore();
    const error = direction === "push"
      ? new SyncBlobUploadError(503, "sync_paused", "paused")
      : new SyncBlobDownloadError(503, "paused", "sync_paused");
    const mutation = { entryId: "note", mutationId: "local-edit", baseRevision: 3,
      op: "upsert" as const, blobId: "local-blob", hash: "local-hash", encryptedMetadata: "encrypted", createdAt: 1 };
    await store.markEntryDirty(mutation);
    const pushPendingMutations = vi.fn(async () => {
      if (direction === "push") throw error;
      return createPushResult();
    });
    const pullOnce = vi.fn(async () => {
      if (direction === "pull") throw error;
    });
    const onTerminalStop = vi.fn();
    const autoLoop = createAutoLoop(store, { pushPendingMutations, pullOnce, onTerminalStop });
    await autoLoop.start();
    expect(await autoLoop.syncNow()).toBe(false);
    const calls = [pushPendingMutations.mock.calls.length, pullOnce.mock.calls.length];
    await vi.advanceTimersByTimeAsync(300_000);
    expect([pushPendingMutations.mock.calls.length, pullOnce.mock.calls.length]).toEqual(calls);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
    expect(autoLoop.isActive()).toBe(false);
    expect(await store.getDirtyEntryMutation("note")).toEqual(mutation);
    await store.close();
  });
});
