import { useTestTimers } from "../../support/clock/timers";
import { describe, expect, vi } from "vitest";
import { ApiRequestError } from "@synch/sync-transport/http";
import {
  SyncRealtimeConnectionError,
  SyncRealtimeError,
} from "../../../src/transport/realtime/contracts";
import { it } from "./helpers";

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

  it.for([1013, 4403])("maps repair close code %i to the pause callback", async (code, { sync }) => {
    const onRemoteVaultUnavailable = vi.fn();
    const onTerminalStop = vi.fn();
    const loop = sync.create({ onRemoteVaultUnavailable, onTerminalStop });
    await loop.startAutoSync();
    sync.callbacks[0]!.onClose({ code, reason: "sync paused for vault repair" });
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({
      type: "sync_paused", error: expect.any(Error),
    });
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
  });
});

describe("server pause terminal handling", () => {
  const errors = [
    new ApiRequestError(503, "sync_paused", "paused"),
    new ApiRequestError(403, "forbidden", "vault sync is temporarily paused for repair"),
    new SyncRealtimeError("sync_paused", "paused"),
  ];

  it.for(errors)("passes the original token error to the pause callback", async (error, { sync }) => {
    const onTerminalStop = vi.fn();
    const onRemoteVaultUnavailable = vi.fn();
    const loop = sync.create({
      getSyncToken: async () => { throw error; },
      onTerminalStop,
      onRemoteVaultUnavailable,
    });
    await loop.startAutoSync();
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
    expect(onTerminalStop.mock.calls[0]![0].error).toBe(error);
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
  });
});
