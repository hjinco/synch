import { testScan } from "../test-support/operations";
import { describe, expect } from "vitest";
import { it } from "../test-support/memory/store-test";
import { encodeUtf8 } from "./content";
import { createBytesInFlightBudget, SyncContentRuntime } from "./content-runtime";

describe("Wasm byte reservations", () => {
  it("rejects invalid byte counts without disturbing queued reservations", async () => {
    const budget = createBytesInFlightBudget(10);
    const held = await budget.reserve(10);
    const waiting = budget.reserve(3);
    await expect(budget.reserve(NaN)).rejects.toThrow("finite and non-negative");
    expect(budget.pendingReservations).toBe(1);
    held.release();
    const next = await waiting;
    expect(budget.bytesInFlight).toBe(3);
    next.release();
    expect(budget.bytesInFlight).toBe(0);
  });

  it("accounts unknown admitted inputs without deadlocking and blocks new work", async () => {
    const budget = createBytesInFlightBudget(10);
    const runtime = new SyncContentRuntime({ byteBudget: budget });
    const group = await runtime.reserve(0);
    group.retain(20);
    const waiting = runtime.reserve(1);
    expect(budget.bytesInFlight).toBe(20);
    expect(budget.pendingReservations).toBe(1);
    group.retain(5);
    expect(budget.bytesInFlight).toBe(25);
    group.release();
    const next = await waiting;
    expect(budget.bytesInFlight).toBe(1);
    next.release();
    expect(() => group.retain(1)).toThrow("released");
    expect(budget.bytesInFlight).toBe(0);
    await runtime.dispose();
  });

  it("rejects waiting and future callers with the first disposal error and permits final releases", async () => {
    const budget = createBytesInFlightBudget(10);
    const runtime = new SyncContentRuntime({ byteBudget: budget });
    const held = await runtime.reserve(10);
    const waiting = budget.reserve(1);
    const exclusive = runtime.reserveExclusive();
    const reason = new Error("shutdown");
    budget.dispose(reason);
    budget.dispose(new Error("second shutdown"));
    await expect(waiting).rejects.toBe(reason);
    await expect(exclusive).rejects.toBe(reason);
    await expect(runtime.reserve(0)).rejects.toBe(reason);
    expect(() => runtime.createRetryCache()).toThrow(reason);
    expect(budget.pendingReservations).toBe(0);
    held.release();
    expect(budget.bytesInFlight).toBe(0);
    await runtime.dispose();
  });

  it("wakes waiters when the generated Wasm handle is freed", async () => {
    const budget = createBytesInFlightBudget(10);
    const held = await budget.reserve(10);
    const waiting = budget.reserve(1);
    held.free();
    const next = await waiting;
    expect(budget.bytesInFlight).toBe(1);
    next.release();
    next.free();
    expect(budget.bytesInFlight).toBe(0);
  });

  it("returns an owned runtime reservation only once", async () => {
    const budget = createBytesInFlightBudget(10);
    const runtime = new SyncContentRuntime({ byteBudget: budget });
    const reservation = await runtime.reserve(10);
    reservation.release();
    reservation.release();
    expect(budget.bytesInFlight).toBe(0);
    await runtime.dispose();
  });

  it("releases a reservation when work fails and wakes queued work", async () => {
    const budget = createBytesInFlightBudget(10);
    const runtime = new SyncContentRuntime({ byteBudget: budget });
    const failed = runtime.withReservation(10, async () => {
      throw new Error("hash failed");
    });
    const queued = runtime.withReservation(1, async () => "continued");

    await expect(failed).rejects.toThrow("hash failed");
    await expect(queued).resolves.toBe("continued");
    expect(budget.bytesInFlight).toBe(0);
  });

  it("reserves before reading and releases after a hash failure", async ({ store }) => {
    const budget = createBytesInFlightBudget(4);
    let readStartedWithReservation = false;

    const service = testScan({
      getSyncStore: () => store,
      getRemoteVaultKey: () => new Uint8Array(32),
      shouldSyncPath: () => true,
      scanner: {
        async listFiles() {
          return [
            {
              path: "note.md",
              mtime: 1,
              size: 4,
              async readBytes() {
                readStartedWithReservation = budget.bytesInFlight === 4;
                return encodeUtf8("body");
              },
            },
          ];
        },
      },
      contentRuntime: new SyncContentRuntime({
        byteBudget: budget,
        hasher: {
          async hash() {
            throw new Error("hash failed");
          },
          async hashAndReturnBytes() {
            throw new Error("hash failed");
          },
        },
      }),
    });

    await expect(service.reconcileOnce()).rejects.toThrow("hash failed");
    expect(readStartedWithReservation).toBe(true);
    expect(budget.bytesInFlight).toBe(0);
  });
});
