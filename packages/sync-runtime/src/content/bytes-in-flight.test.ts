import { testScan } from "../test-support/operations";
import { describe, expect } from "vitest";
import { it } from "../test-support/memory/store-test";
import { BytesInFlightBudget } from "./bytes-in-flight";
import { encodeUtf8 } from "./content";
import { SyncContentRuntime } from "./content-runtime";

describe("BytesInFlightBudget", () => {
  it("keeps the reservation and waiting order intact after an invalid release", async () => {
    const budget = new BytesInFlightBudget(10);
    await budget.acquire(10);
    const waiting = budget.acquire(3);
    expect(() => budget.release(11)).toThrow("Released more bytes");
    expect(budget.bytesInFlight).toBe(10);
    expect(budget.pendingReservations).toBe(1);
    budget.release(10);
    await waiting;
    budget.release(3);
    expect(budget.bytesInFlight).toBe(0);
  });

  it("allows multiple smaller files without exceeding the budget", async () => {
    const budget = new BytesInFlightBudget(10);

    await budget.acquire(6);
    await budget.acquire(4);
    const queued = budget.acquire(1);
    await Promise.resolve();

    expect(budget.bytesInFlight).toBe(10);
    expect(budget.pendingReservations).toBe(1);

    budget.release(6);
    await queued;

    expect(budget.bytesInFlight).toBe(5);
    expect(budget.bytesInFlight).toBeLessThanOrEqual(10);
  });

  it("allows an oversized file only when it can run alone", async () => {
    const budget = new BytesInFlightBudget(10);

    await budget.acquire(4);
    const oversized = budget.acquire(11);
    await Promise.resolve();
    expect(budget.pendingReservations).toBe(1);

    budget.release(4);
    await oversized;

    expect(budget.bytesInFlight).toBe(11);
    const blockedWhileOversized = budget.acquire(1);
    await Promise.resolve();
    expect(budget.pendingReservations).toBe(1);

    budget.release(11);
    await blockedWhileOversized;
    expect(budget.bytesInFlight).toBe(1);
  });

  it("does not let small files overtake a waiting oversized file", async () => {
    const budget = new BytesInFlightBudget(10);
    await budget.acquire(4);
    const order: string[] = [];
    const large = budget.acquire(11).then(() => { order.push("large"); });
    const small = budget.acquire(1).then(() => { order.push("small"); });
    await Promise.resolve();
    expect(order).toEqual([]);
    budget.release(4);
    await large;
    expect(order).toEqual(["large"]);
    expect(budget.bytesInFlight).toBe(11);
    budget.release(11);
    await small;
    budget.release(1);
    expect(budget.bytesInFlight).toBe(0);
  });

  it("accounts unknown admitted inputs without deadlocking and blocks new work", async () => {
    const budget = new BytesInFlightBudget(10);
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

  it("reclaims the oldest idle buffer and stops when the waiter fits", async () => {
    const budget = new BytesInFlightBudget(10);
    const runtime = new SyncContentRuntime({ byteBudget: budget });
    const released: string[] = [];
    for (const id of ["first", "second"]) {
      const { release } = await runtime.reserve(5);
      runtime.registerIdleContent({
        async reclaim() { released.push(id); release(); },
        async dispose() { released.push("dispose " + id); release(); },
      });
    }
    const active = await runtime.reserve(5);
    expect(released).toEqual(["first"]);
    active.release();
    await runtime.dispose();
    expect(released).toEqual(["first", "dispose second"]);
    expect(budget.bytesInFlight).toBe(0);
  });

  it("returns an owned runtime reservation only once", async () => {
    const budget = new BytesInFlightBudget(10);
    const runtime = new SyncContentRuntime({ byteBudget: budget });
    const reservation = await runtime.reserve(10);
    reservation.release();
    reservation.release();
    expect(budget.bytesInFlight).toBe(0);
    await runtime.dispose();
  });

  it("releases a reservation when work fails and wakes queued work", async () => {
    const budget = new BytesInFlightBudget(10);
    const failed = budget.withReservation(10, async () => {
      throw new Error("hash failed");
    });
    const queued = budget.withReservation(1, async () => "continued");

    await expect(failed).rejects.toThrow("hash failed");
    await expect(queued).resolves.toBe("continued");
    expect(budget.bytesInFlight).toBe(0);
  });

  it("reserves before reading and releases after a hash failure", async ({ store }) => {
    const budget = new BytesInFlightBudget(4);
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
