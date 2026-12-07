import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { SyncRealtimeError, type SyncRealtimeCallbacks } from "../../remote/realtime/protocol";
import { createRealtimeClient, createToken, it } from "./helpers";

describe("SyncAutoLoop remote cursors", () => {
  it("pulls after reconnecting when the server cursor is ahead of the local cursor", async ({
    store,
    sync,
  }) => {
    await store.setCursor(10);

    const autoLoop = sync.create({ realtimeClient: createRealtimeClient(undefined, undefined, 11) });

    await autoLoop.start();
    await vi.waitFor(() => expect(sync.pullOnce).toHaveBeenCalled());

    expect(sync.pushPendingMutations).toHaveBeenCalledTimes(0);
    expect(sync.pullOnce).toHaveBeenCalledTimes(1);
    expect(sync.pullOnce).toHaveBeenCalledWith(expect.objectContaining({ serverCursor: 11 }));
  });

  it("does not pull after reconnecting when the server cursor matches the local cursor", async ({
    store,
    sync,
  }) => {
    await store.setCursor(10);

    const autoLoop = sync.create({ realtimeClient: createRealtimeClient(undefined, undefined, 10) });

    await autoLoop.start();
    await Promise.resolve();

    expect(sync.pushPendingMutations).toHaveBeenCalledTimes(0);
    expect(sync.pullOnce).toHaveBeenCalledTimes(0);
  });

  it("stops without reconnecting when the local cursor is ahead of the server", async ({ store, sync }) => {
    useTestTimers();
    await store.setCursor(10);

    const onError = vi.fn();
    const openSession = vi.fn(createRealtimeClient(undefined, undefined, 9).openSession);
    const autoLoop = sync.create({ realtimeClient: { openSession }, reconnectDelayMs: 100, onError });

    await autoLoop.start();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(openSession).toHaveBeenCalledTimes(1);
    expect(sync.pushPendingMutations).not.toHaveBeenCalled();
    expect(sync.pullOnce).not.toHaveBeenCalled();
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

    await autoLoop.start();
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
    const pullOnce = vi.fn(async () => {
      throw cursorError;
    });
    const onError = vi.fn();
    const onTerminalStop = vi.fn();
    const autoLoop = sync.create({
      pullOnce,
      realtimeClient: createRealtimeClient(undefined, undefined, 10),
      syncRetryBaseDelayMs: 100,
      onError,
      onTerminalStop,
    });

    await autoLoop.start();
    autoLoop.requestPull();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(pullOnce).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(cursorError);
    expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "sync_history_mismatch", error: cursorError });
    expect(onError).toHaveBeenCalledBefore(onTerminalStop);
  });

  it("pulls when the realtime socket reports cursor advancement", async ({ sync }) => {
    const autoLoop = sync.create();

    await autoLoop.start();
    sync.callbacks[0]?.onCursorAdvanced(12);
    await vi.waitFor(() => expect(sync.pullOnce).toHaveBeenCalled());

    expect(sync.pushPendingMutations).toHaveBeenCalledTimes(0);
    expect(sync.pullOnce).toHaveBeenCalledTimes(1);
    expect(sync.pullOnce).toHaveBeenCalledWith(expect.objectContaining({ serverCursor: 0 }));
  });

  it("runs one follow-up pull for cursor notifications received during a pull", async ({ sync }) => {
    const autoLoop = sync.create();
    await autoLoop.start();
    const [socket] = sync.callbacks;
    sync.pullOnce.mockImplementationOnce(async () => {
      socket.onCursorAdvanced(13);
      socket.onCursorAdvanced(14);
    });

    socket.onCursorAdvanced(12);
    await autoLoop.waitForInFlightDrain();

    expect(sync.pullOnce).toHaveBeenCalledTimes(2);
    expect(sync.pushPendingMutations).not.toHaveBeenCalled();
  });
});
