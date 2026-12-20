import { useTestTimers } from "../../support/clock/timers";
import { describe, expect, vi } from "bun:test";
import { ApiRequestError } from "@synch/sync-transport/http";
import {
  SyncRealtimeConnectionError,
  SyncRealtimeError,
} from "../../../src/transport/realtime/contracts";
import { createToken, it } from "./helpers";

describe("SyncRuntime retry flow", () => {
  it("requests credentials again when the server expires the socket", async ({ sync }) => {
    useTestTimers();
    const getSyncToken = vi.fn(async () => createToken());
    const onTerminalStop = vi.fn();
    const loop = await sync.create({ getSyncToken, onTerminalStop });
    await loop.startAutoSync();
    getSyncToken.mockClear();

    sync.callbacks[0]!.onClose({ code: 1012, reason: "refresh sync credentials" });
    await vi.advanceTimersToNextTimerAsync();

    expect(getSyncToken).toHaveBeenCalled();
    expect(sync.callbacks).toHaveLength(2);
    expect(onTerminalStop).not.toHaveBeenCalled();
  });

  it("fires the JS reconnect timer once after a connection error and close", async ({ sync }) => {
    useTestTimers();

    const states: string[] = [];
    const onError = vi.fn();

    const autoLoop = await sync.create({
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
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersToNextTimerAsync();

    expect(sync.callbacks).toHaveLength(2);
    expect(states[states.length - 1]).toBe("live");
  });

  it("stops instead of reconnecting when the active remote vault becomes unavailable", async ({
    sync,
  }) => {
    useTestTimers();

    const onRemoteVaultUnavailable = vi.fn();
    const autoLoop = await sync.create({ onRemoteVaultUnavailable });

    await autoLoop.startAutoSync();

    sync.callbacks[0]?.onClose({ code: 4403, reason: "vault deleted" });
    await vi.runOnlyPendingTimersAsync();

    expect(sync.callbacks).toHaveLength(1);
    expect(onRemoteVaultUnavailable).toHaveBeenCalledTimes(1);
    expect(onRemoteVaultUnavailable.mock.calls[0]?.[0]).toMatchObject({
      remoteVaultId: "vault-1",
      reason: "not_found",
    });
  });

  it("reconnects when a non-unavailable close reason mentions the local vault", async ({
    sync,
  }) => {
    useTestTimers();

    const onRemoteVaultUnavailable = vi.fn();
    const autoLoop = await sync.create({ onRemoteVaultUnavailable });

    await autoLoop.startAutoSync();

    sync.callbacks[0]?.onClose({
      code: 0,
      reason: "connection replaced by a newer sync session for this local vault",
    });
    await vi.runOnlyPendingTimersAsync();

    expect(sync.callbacks).toHaveLength(2);
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
  });

  it.for([1013, 4403])(
    "maps repair close code %i to the pause callback",
    async (code, { sync }) => {
      const onRemoteVaultUnavailable = vi.fn();
      const onTerminalStop = vi.fn();
      const loop = await sync.create({ onRemoteVaultUnavailable, onTerminalStop });
      await loop.startAutoSync();
      sync.callbacks[0]!.onClose({ code, reason: "sync paused for vault repair" });
      expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({
        type: "sync_paused",
        error: expect.any(Error),
      });
      expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
    },
  );
});

describe("server pause terminal handling", () => {
  const errors = [
    new ApiRequestError(503, "sync_paused", "paused"),
    new ApiRequestError(403, "forbidden", "vault sync is temporarily paused for repair"),
    new SyncRealtimeError("sync_paused", "paused"),
  ];

  it.for(errors)(
    "passes the original token error to the pause callback",
    async (error, { sync }) => {
      const onTerminalStop = vi.fn();
      const onRemoteVaultUnavailable = vi.fn();
      const loop = await sync.create({
        getSyncToken: async () => {
          throw error;
        },
        onTerminalStop,
        onRemoteVaultUnavailable,
      });
      await loop.startAutoSync();
      expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_paused", error });
      expect(onTerminalStop.mock.calls[0]![0].error).toBe(error);
      expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
    },
  );
});
