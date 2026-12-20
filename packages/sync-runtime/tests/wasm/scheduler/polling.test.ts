import { expect, vi } from "bun:test";
import { useTestTimers } from "../../support/clock/timers";
import { it } from "./helpers";

it("starts one JS polling timer and clears it on stop", async ({ sync }) => {
  useTestTimers();
  const listFiles = vi.fn(async () => []);
  const loop = await sync.create({ scanner: { listFiles }, poll: true });
  await loop.startAutoSync();
  await loop.startAutoSync();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(listFiles).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(listFiles).toHaveBeenCalledOnce();
  loop.stopAutoSync();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listFiles).toHaveBeenCalledOnce();
});
