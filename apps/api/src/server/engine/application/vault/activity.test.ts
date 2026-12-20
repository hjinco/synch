import { expect, it, vi } from "vitest";
import { VaultActivity } from "./activity";

it("closes admission immediately but waits for running work to finish", async () => {
  const activity = new VaultActivity(Date.now);
  const release = Promise.withResolvers<void>();
  const running = activity.run(() => release.promise);
  activity.pause();
  const work = vi.fn();
  const queued = activity.run(work);
  const closed = vi.fn();
  const shutdown = activity.close().then(closed);

  await expect(queued).rejects.toMatchObject({ code: "not_found" });
  await expect(activity.run(work)).rejects.toMatchObject({ code: "not_found" });
  expect(work).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  release.resolve();
  await Promise.all([running, shutdown]);
  expect(closed).toHaveBeenCalledTimes(1);
});

it("counts a failed request as activity and drains it before resuming waiters", async () => {
  let now = 10;
  const activity = new VaultActivity(() => now);
  const release = Promise.withResolvers<void>();
  const running = activity.run(() => release.promise);
  const pause = activity.pause();
  const queued = activity.run((waited) => waited);
  now = 20;
  expect(activity.lastActiveAt(now)).toBe(20);
  release.reject(new Error("failed"));
  await expect(running).rejects.toThrow("failed");
  await pause.drained;
  now = 30;
  expect(activity.lastActiveAt(now)).toBe(20);
  activity.resume();
  expect(await queued).toBe(true);
  expect(await activity.run((waited) => waited)).toBe(false);
});
