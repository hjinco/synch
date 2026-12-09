import type { SyncRealtimeCallbacks } from "../../test-support/remote/session-contracts";
import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { SyncRealtimeError } from "../../realtime-contracts";
import { createRealtimeClient, createToken, it } from "./helpers";

describe("SyncRuntime remote cursors", () => {
  it("stops without reconnecting when the local cursor is ahead of the server", async ({ store, sync }) => {
    useTestTimers();
    await store.setCursor(10);

    const onError = vi.fn();
    const openSession = vi.fn(createRealtimeClient(undefined, undefined, 9).openSession);
    const autoLoop = sync.create({ realtimeClient: { openSession }, reconnectDelayMs: 100, onError });

    await autoLoop.startAutoSync();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(openSession).toHaveBeenCalledTimes(1);
    expect(sync.onPush).not.toHaveBeenCalled();
    expect(sync.onPull).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "cursor_ahead_of_server" });
  });

  it("reports a server cursor mismatch once and does not reconnect", async ({ store, sync }) => {
    useTestTimers();
    await store.setCursor(10);
    const cursorError = new SyncRealtimeError("cursor_ahead_of_server", "simulated cursor mismatch");
    const openSession = vi.fn(async (
      _apiBaseUrl: string,
      _token: ReturnType<typeof createToken>,
      _lastKnownCursor: number,
      callbacks: SyncRealtimeCallbacks,
    ) => {
      callbacks.onError(cursorError);
      throw cursorError;
    });
    const onError = vi.fn();
    const onTerminalStop = vi.fn();
    const autoLoop = sync.create({
      realtimeClient: { openSession },
      reconnectDelayMs: 100,
      onError,
      onTerminalStop,
    });

    await autoLoop.startAutoSync();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(openSession).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(cursorError);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_history_mismatch", error: cursorError });
    expect(onError).toHaveBeenCalledBefore(onTerminalStop);
  });

  it("stops without retrying when pull reports that the cursor is ahead", async ({ store, sync }) => {
    useTestTimers();
    await store.setCursor(10);
    const cursorError = new SyncRealtimeError("cursor_ahead_of_server", "simulated cursor mismatch");
    const onPull = vi.fn(async () => {
      throw cursorError;
    });
    const onError = vi.fn();
    const onTerminalStop = vi.fn();
    const autoLoop = sync.create({
      onPull,
      realtimeClient: createRealtimeClient(undefined, undefined, 10),
      syncRetryBaseDelayMs: 100,
      onError,
      onTerminalStop,
    });

    await autoLoop.startAutoSync();
    autoLoop.advanceCursor();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(onPull).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(cursorError);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_history_mismatch", error: cursorError });
    expect(onError).toHaveBeenCalledBefore(onTerminalStop);
  });

  it("pulls when the realtime socket reports cursor advancement", async ({ sync }) => {
    const autoLoop = sync.create();

    await autoLoop.startAutoSync();
    sync.callbacks[0]?.onCursorAdvanced(12);
    await vi.waitFor(() => expect(sync.onPull).toHaveBeenCalled());

    expect(sync.onPush).toHaveBeenCalledTimes(0);
    expect(sync.onPull).toHaveBeenCalledTimes(1);
    expect(sync.onPull).toHaveBeenCalledWith(expect.objectContaining({ serverCursor: 0 }));
  });
});
