import { expect, it } from "bun:test";
import { syncAndDrain } from "./device";
import { transferControls } from "./runtime";

it("waits for a concurrent save before flushing the pending push, without another sync", async () => {
  const saves: Promise<void>[] = [];
  const order: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const transfer = syncAndDrain({
    async transferNow() {
      order.push("transfer");
      saves.push(pending.then(() => { order.push("save"); }));
      return false;
    },
    hasInFlightSync: () => true,
    async drain() { order.push("drain"); },
  }, saves);
  await Promise.resolve();
  expect(order).toEqual(["transfer"]);
  release();
  await transfer;
  expect(order).toEqual(["transfer", "save", "drain"]);
});

it("rejects an incomplete transfer without both a new save and outstanding work", async () => {
  for (const [saved, active] of [[false, false], [false, true], [true, false]]) {
    const saves = [Promise.resolve()];
    let drained = false;
    await expect(syncAndDrain({
      async transferNow() {
        if (saved) saves.push(Promise.resolve());
        return false;
      },
      hasInFlightSync: () => active,
      async drain() { drained = true; },
    }, saves)).rejects.toThrow("transferNow did not complete successfully");
    expect(drained).toBe(false);
  }
});

it("selects the transfer commands when a runtime also supports full sync", async () => {
  const engine = {
    async startTransfers() { return true; },
    stopTransfers() {},
    async transferNow() { return true; },
    hasInFlightSync: () => false,
    async drain() {},
    async syncNow() { throw new Error("unexpected scan"); },
  };
  expect(transferControls(engine)).toBe(engine);
  await syncAndDrain(transferControls(engine), []);
});

it("uses the historical transfer API on older comparison checkouts", async () => {
  const events: string[] = [];
  const engine = {
    events,
    async startAutoSync() { this.events.push("start"); return true; },
    stopAutoSync() { this.events.push("stop"); },
    async syncNow() { this.events.push("transfer"); return true; },
    hasInFlightSyncWork() { this.events.push("busy"); return false; },
    async flushDebouncedPushAndWaitForInFlight() { this.events.push("flush"); },
  };
  const previous = transferControls(engine);
  await previous.startTransfers();
  await syncAndDrain(previous, []);
  expect(previous.hasInFlightSync()).toBe(false);
  previous.stopTransfers();
  const recent = transferControls({ ...engine, async drain() { events.push("drain"); } });
  await syncAndDrain(recent, []);
  expect(events).toEqual(["start", "transfer", "flush", "busy", "stop", "transfer", "drain"]);
});
