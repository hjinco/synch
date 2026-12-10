import { createBytesInFlightBudget } from "@synch/sync-runtime/content";
import { expect, it, vi } from "vitest";
import { createTestContentRuntime, holdFileRead } from "../../support/fixtures/content-runtime";

it("rejects queued and future file reads with the original JS disposal error", async () => {
  const budget = createBytesInFlightBudget(1);
  const runtime = createTestContentRuntime({ byteBudget: budget });
  const other = createTestContentRuntime({ byteBudget: budget });
  const release = await holdFileRead(other);
  const read = vi.fn(async () => new Uint8Array(1));
  const reason = new Error("vault closed");
  try {
    const waiting = runtime.hashFile("queued.bin", 1, read);
    const rejected = expect(waiting).rejects.toBe(reason);
    await new Promise(resolve => setTimeout(resolve, 0));
    budget.dispose(reason);
    budget.dispose(new Error("second shutdown"));
    await rejected;
    await expect(runtime.hashFile("later.bin", 1, read)).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
  } finally {
    await release();
  }
});

it("admits the next file after a read fails at the memory limit", async () => {
  const runtime = createTestContentRuntime({ maxBytesInFlight: 1 });
  const error = new Error("read failed");
  const failed = runtime.hashFile("first.bin", 1, async () => { throw error; });
  const next = runtime.hashFile("next.bin", 1, async () => new Uint8Array(1));
  await expect(failed).rejects.toBe(error);
  await expect(next).resolves.toEqual(expect.any(String));
});

it("isolates equal limits and keeps a borrowed budget usable after one host closes", async () => {
  const shared = createBytesInFlightBudget(1);
  const first = createTestContentRuntime({ byteBudget: shared });
  const second = createTestContentRuntime({ byteBudget: shared });
  const independent = createTestContentRuntime({ maxBytesInFlight: 1 });
  const release = await holdFileRead(first);
  const read = vi.fn(async () => new Uint8Array(1));
  const queued = first.hashFile("queued.bin", 1, read);
  try {
    await second.dispose();
    await independent.hashFile("other.bin", 1, async () => new Uint8Array(1));
    expect(read).not.toHaveBeenCalled();
  } finally {
    await release();
  }
  await expect(queued).resolves.toEqual(expect.any(String));
  expect(read).toHaveBeenCalledOnce();
  shared.dispose();
});
