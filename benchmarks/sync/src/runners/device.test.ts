import { expect, it } from "bun:test";
import { syncAndDrain } from "./device";

it("waits for a concurrent save before flushing the pending push, without another sync", async () => {
  const saves: Promise<void>[] = [];
  const order: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const transfer = syncAndDrain({
    async syncNow() {
      order.push("transfer");
      saves.push(pending.then(() => { order.push("save"); }));
      return false;
    },
    hasInFlightSyncWork: () => true,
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
      async syncNow() {
        if (saved) saves.push(Promise.resolve());
        return false;
      },
      hasInFlightSyncWork: () => active,
      async drain() { drained = true; },
    }, saves)).rejects.toThrow("syncNow did not complete successfully");
    expect(drained).toBe(false);
  }
});
