import { expect, it, vi } from "vitest";
import { UploadLocks } from "./upload-locks";

it("starts independent writes immediately, serializing retries even after failure", async () => {
  const locks = new UploadLocks();
  const gate = Promise.withResolvers<void>();
  const start = vi.fn(async () => gate.promise);
  const writes = Array.from({ length: 32 }, (_, i) => locks.run(String(i), start));
  const retry = vi.fn(async () => {
    throw new Error("failed");
  });
  const last = vi.fn(async () => {});
  const failed = locks.run("0", retry);
  const done = locks.run("0", last);
  expect(start).toHaveBeenCalledTimes(32);
  expect(retry).not.toHaveBeenCalled();
  expect(last).not.toHaveBeenCalled();
  gate.resolve();
  await expect(failed).rejects.toThrow("failed");
  await Promise.all([...writes, done]);
  expect(retry).toHaveBeenCalledWith(true);
  expect(last).toHaveBeenCalledWith(true);
  expect(retry).toHaveBeenCalledBefore(last);
  await locks.run("0", last);
  expect(last).toHaveBeenLastCalledWith(false);
});

it.each(["waiting", "handoff"])("skips a cancelled retry during %s", async (when) => {
  const locks = new UploadLocks();
  const gate = Promise.withResolvers<void>();
  const first = locks.run("id", () => gate.promise);
  const controller = new AbortController();
  const skipped = vi.fn(async () => {});
  const cancelled = locks.run("id", skipped, controller.signal);
  const last = locks.run("id", async (waited) => waited);
  if (when === "waiting") controller.abort();
  gate.resolve();
  if (when === "handoff") queueMicrotask(() => controller.abort());
  await expect(cancelled).rejects.toThrow("upload_cancelled");
  expect(skipped).not.toHaveBeenCalled();
  await first;
  await expect(last).resolves.toBe(true);
});
