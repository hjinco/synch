import { expect, it, vi } from "bun:test";
import { digest, SnapshotVault, wasm } from "../../harness/wasm";
import { MiB, scratch, transferFixture } from "./fixture";

const setup = transferFixture();

it("prices an exclusive Markdown replacement from the larger installed base and verifies the smaller result", async () => {
  const { baseUrl, remote } = await setup();
  const sender = await wasm(baseUrl, remote);
  const base = new Uint8Array(10 * MiB).fill(65);
  sender.vault.seedFile("a.md", base);
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  const vault = new SnapshotVault();
  const replace = vi.fn(async (path: string, previous: string, next: string) => {
    expect(typeof previous).toBe("string");
    expect(digest(new TextEncoder().encode(previous))).toBe(digest(base));
    await vault.writeText(path, next);
    return true;
  });
  Object.assign(vault, {
    blockWrites: { create: true, replaceText: true },
    canCompareTextForWrite: () => true,
    writeTextIfUnchanged: replace,
  });
  const initial = await wasm(baseUrl, remote, vault);
  expect((await initial.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(digest(await vault.readBytes("a.md"))).toBe(digest(base));
  initial.check();
  await initial.close();
  await sender.device.write("a.md", "x");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  const limit = 32 * MiB;
  const reader = await wasm(baseUrl, remote, vault, initial.store, limit);
  expect((await reader.device.runtime.syncOnce(undefined)).complete).toBe(true);
  reader.check(scratch + 3 + 5 * base.length - limit);
  expect(replace).toHaveBeenCalledOnce();
  expect(await vault.readText("a.md")).toBe("x");
  expect(await reader.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
});

it.each(["original", "replacement"])(
  "defers a string allocation failure for the %s without pinning a stale manifest",
  async (side) => {
    const { baseUrl, remote } = await setup();
    const sender = await wasm(baseUrl, remote);
    const original = "a".repeat(1729);
    sender.vault.seedText("a.md", original);
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    const reader = await wasm(baseUrl, remote);
    const { vault, store, device } = reader;
    Object.assign(vault, {
      blockWrites: { create: true, replaceText: true },
      canCompareTextForWrite: (expected: string) => expected === original,
      writeTextIfUnchanged: async (path: string, expected: string, next: string) => {
        expect(expected).toBe(original);
        await vault.writeText(path, next);
        return true;
      },
    });
    expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
    const length = 8 * MiB + 1;
    await sender.device.write("a.md", new Uint8Array(length).fill(65));
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    await sender.device.write("b.md", "independent");
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    let rejected = false;
    const events = vi.spyOn(device.diagnostics, "record");
    const decode = TextDecoder.prototype.decode;
    const decoder = vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
      this: TextDecoder,
      input,
      options,
    ) {
      if (input?.byteLength === (side === "original" ? original.length : length)) {
        rejected = true;
        throw new RangeError("String too long");
      }
      return decode.call(this, input, options);
    });
    try {
      await device.runtime.syncOnce(undefined);
    } finally {
      decoder.mockRestore();
    }
    expect(rejected).toBe(true);
    expect(events).toHaveBeenCalledWith({
      type: "installation_deferred",
      reason: "buffer_unavailable",
    });
    reader.check();
    expect(await vault.readText("a.md")).toBe(original);
    expect(await vault.readText("b.md")).toBe("independent");
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
    await sender.device.write("a.md", "latest");
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
    expect(await vault.readText("a.md")).toBe("latest");
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 4 });
    reader.check();
  },
);
