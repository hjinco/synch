import type { SyncRealtimeCallbacks } from "../../test-support/remote/session-contracts";
import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { ApiRequestError } from "@synch/sync-transport/http";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { SyncBlobDownloadError, SyncBlobUploadError } from "../../remote/transfer/blob-client";
import {
  SyncRealtimeConnectionError,
  SyncRealtimeError,
} from "../../remote/realtime/contracts";
import { createAutoLoop, createRealtimeClient, it } from "./helpers";
import { markEntryDirty } from "../../test-support/entries";

describe("SyncRuntime retry flow", () => {
  it("fires the JS reconnect timer once after a connection error and close", async ({ sync }) => {
    useTestTimers();

    const states: string[] = [];
    const onError = vi.fn();

    const autoLoop = sync.create({
      reconnectDelayMs: 1_000,
      onError,
      onConnectionStateChange(state) {
        states.push(state);
      },
    });

    await autoLoop.startAutoSync();
    expect(sync.callbacks).toHaveLength(1);

    sync.callbacks[0]?.onError(new SyncRealtimeConnectionError("sync websocket connection failed"));
    sync.callbacks[0]?.onClose({ code: 1006, reason: "connection closed" });
    expect(onError).not.toHaveBeenCalled();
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

    await autoLoop.startAutoSync();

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

    await autoLoop.startAutoSync();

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

      await autoLoop.startAutoSync();

      callbacks[0]?.onClose({ code, reason: "sync paused for vault repair" });
      await vi.advanceTimersByTimeAsync(300_000);

      expect(callbacks).toHaveLength(1);
      autoLoop.notifyLocalChange();
      expect(autoLoop.hasInFlightSyncWork()).toBe(false);
      expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({
        type: "sync_paused",
        error: expect.any(Error),
      });

      // An explicit restart is still possible after the operator resumes the vault.
      await autoLoop.startAutoSync();
      expect(callbacks).toHaveLength(2);
      expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();

      autoLoop.stopAutoSync();
      await store.close();
    },
  );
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
      onPull: vi.fn(),
      onTerminalStop,
      onRemoteVaultUnavailable,
    });
    await autoLoop.startAutoSync();
    await vi.advanceTimersByTimeAsync(300_000);
    await autoLoop.resumeAutoSyncConnection();
    expect(getSyncToken).toHaveBeenCalledTimes(1);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
    autoLoop.notifyLocalChange();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    await store.close();
  });

  it("stops pending work on a session error and only notifies once when close follows", async ({ sync }) => {
    useTestTimers();
    const callbacks: SyncRealtimeCallbacks[] = [];

    const onTerminalStop = vi.fn();
    const onError = vi.fn();
    const autoLoop = sync.create({
      onPull: vi.fn(),
      realtimeClient: createRealtimeClient((next) => callbacks.push(next)),
      onTerminalStop,
      onError,
    });
    await autoLoop.startAutoSync();
    autoLoop.notifyLocalChange();
    callbacks[0].onError(new SyncRealtimeError("sync_paused", "paused"));
    callbacks[0].onClose({ code: 1013, reason: "sync paused for vault repair" });
    autoLoop.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(callbacks).toHaveLength(1);
    expect(sync.onPush).not.toHaveBeenCalled();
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
    await markEntryDirty(store, mutation);
    const onPush = vi.fn(async () => {
      if (direction === "push") throw error;
    });
    const onPull = vi.fn(async () => {
      if (direction === "pull") throw error;
    });
    const onTerminalStop = vi.fn();
    const autoLoop = createAutoLoop(store, { onPush, onPull, onTerminalStop });
    await autoLoop.startAutoSync();
    expect(await autoLoop.syncNow()).toBe(false);
    const calls = [onPush.mock.calls.length, onPull.mock.calls.length];
    await vi.advanceTimersByTimeAsync(300_000);
    expect([onPush.mock.calls.length, onPull.mock.calls.length]).toEqual(calls);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
    autoLoop.notifyLocalChange();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    expect(await store.getDirtyEntryMutation("note")).toEqual(mutation);
    await store.close();
  });
});
