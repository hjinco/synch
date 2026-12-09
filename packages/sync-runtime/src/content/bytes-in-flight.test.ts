import { createBytesInFlightBudget } from "./content-runtime";
import { expect, it, vi } from "vitest";
import { createTestContentRuntime, holdFileRead } from "../test-support/fixtures/content-runtime";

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
