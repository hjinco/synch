import { createBytesInFlightBudget } from "@synch/sync-runtime/testing";
import { expect, it, vi } from "bun:test";
import { createTestContentRuntime, holdFileRead } from "../../support/fixtures/content-runtime";

it("rejects queued and future file reads with the original JS disposal error", async () => {
  const budget = createBytesInFlightBudget(1);
  const runtime = createTestContentRuntime({ byteBudget: budget });
  const other = createTestContentRuntime({ byteBudget: budget });
  const release = await holdFileRead(other);
  const read = vi.fn(async () => new Uint8Array(1));
  const reason = new Error("vault closed");
  try {
    const waiting = runtime.hashFile(1, read);
    await new Promise((resolve) => setTimeout(resolve, 0));
    budget.dispose(reason);
    budget.dispose(new Error("second shutdown"));
    await expect(waiting).rejects.toBe(reason);
    await expect(runtime.hashFile(1, read)).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
  } finally {
    await release();
  }
});

it("admits the next file after a read fails at the memory limit", async () => {
  const runtime = createTestContentRuntime({ maxBytesInFlight: 1 });
  const error = new Error("read failed");
  const failed = runtime.hashFile(1, async () => {
    throw error;
  });
  const next = runtime.hashFile(1, async () => new Uint8Array(1));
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
  const queued = first.hashFile(1, read);
  try {
    await second.dispose();
    await independent.hashFile(1, async () => new Uint8Array(1));
    expect(read).not.toHaveBeenCalled();
  } finally {
    await release();
  }
  await expect(queued).resolves.toEqual(expect.any(String));
  expect(read).toHaveBeenCalledOnce();
  shared.dispose();
});

it("bounds a whole-file read on a shared v2 budget and rejects growth before hashing", async () => {
  const budget = createBytesInFlightBudget(2);
  const runtime = createTestContentRuntime({ byteBudget: budget });
  const hash = vi.spyOn(runtime, "hashAndReturnBytes");
  const read = vi.fn(async () => new Uint8Array(2));
  try {
    for (const size of [3, 1.5, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(runtime.hashFile(size, read)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
    await expect(runtime.hashFile(1, read)).rejects.toThrow("exceeds");
    const view = new Uint8Array(64).subarray(1, 3);
    await expect(runtime.hashFile(2, async () => view)).rejects.toThrow("exceeds");
    expect(hash).not.toHaveBeenCalled();
    await expect(runtime.hashFile(2, read)).resolves.toEqual(expect.any(String));
    expect(hash).toHaveBeenCalledOnce();
  } finally {
    budget.dispose();
  }
});
