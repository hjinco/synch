import { SyncEngine } from "@synch/sync-engine";
import { expect, it, vi } from "vitest";
import { SyncContentRuntime } from "../../content/content-runtime";
import { preparePushBatches } from "./batches";

it("commits ready work without waiting for the timer when it owns the next reader's budget", async () => {
  vi.useFakeTimers();
  const runtime = new SyncContentRuntime({ maxBytesInFlight: 1 });
  let loaded = false;
  const batches = preparePushBatches(
    new SyncEngine(),
    { setTimeout, clearTimeout },
    async () => {
      if (loaded) return [];
      loaded = true;
      return [{ entryId: "first" }, { entryId: "second" }];
    },
    2,
    async item => ({ ...item, reservation: await runtime.reserve(1) }),
    () => false,
    item => item.reservation.release(),
    () => runtime.hasWaitingReservations,
  );
  const received: string[] = [];
  const drain = (async () => {
    for await (const batch of batches) received.push(...batch.map(item => item.entryId));
  })();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toEqual(["first", "second"]);
  } finally {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await drain;
    await runtime.dispose();
  }
});
