import type { SyncRealtimeCallbacks } from "../../support/remote/session-contracts";
import { useTestTimers } from "../../support/clock/timers";
import { describe, expect, vi } from "bun:test";
import { SyncRealtimeError } from "../../../src/transport/realtime/contracts";
import { createRealtimeClient, createToken, it } from "./helpers";

describe("SyncRuntime remote cursors", () => {
  it("maps a locally detected cursor mismatch to a realtime error", async ({ store, sync }) => {
    await store.setCursor(10);
    const onError = vi.fn();
    const loop = await sync.create({
      realtimeClient: createRealtimeClient(undefined, undefined, 9),
      onError,
    });
    await loop.startAutoSync();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(SyncRealtimeError));
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "cursor_ahead_of_server" });
  });

  it("reports a server cursor mismatch once and does not reconnect", async ({ store, sync }) => {
    useTestTimers();
    await store.setCursor(10);
    const cursorError = new SyncRealtimeError(
      "cursor_ahead_of_server",
      "simulated cursor mismatch",
    );
    const openSession = vi.fn(
      async (
        _apiBaseUrl: string,
        _token: ReturnType<typeof createToken>,
        _lastKnownCursor: number,
        callbacks: SyncRealtimeCallbacks,
      ) => {
        callbacks.onError(cursorError);
        throw cursorError;
      },
    );
    const onError = vi.fn();
    const onTerminalStop = vi.fn();
    const autoLoop = await sync.create({
      realtimeClient: { openSession },
      onError,
      onTerminalStop,
    });

    await autoLoop.startAutoSync();
    await vi.runOnlyPendingTimersAsync();

    expect(openSession).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(cursorError);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({
      type: "sync_history_mismatch",
      error: cursorError,
    });
    expect(onError).toHaveBeenCalledBefore(onTerminalStop);
  });
});
