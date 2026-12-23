import { expect, it, vi } from "bun:test";
import { wasm } from "../../harness/wasm";
import { transferFixture } from "./fixture";

const setup = transferFixture();
const diskSlots = 4;

function holdRead(content: Awaited<ReturnType<typeof wasm>>["content"], finish: Promise<void>) {
  const started = Promise.withResolvers<void>();
  const busy = content.hashFile(1, async () => {
    started.resolve();
    await finish;
    return new Uint8Array(1);
  });
  return { started: Promise.race([started.promise, busy]), busy };
}

it("rechecks a growing queued event and preserves the offline v3 draft across restart", async () => {
  const { baseUrl, remote } = await setup();
  const first = await wasm(baseUrl, remote);
  const { vault, store } = first;
  const path = "note.md";
  vault.seedText(path, "base");
  expect((await first.device.runtime.syncOnce(undefined)).complete).toBe(true);
  await first.close();

  const offline = await wasm(baseUrl, remote, vault, store);
  const { device, content } = offline;
  const token = vi.spyOn(remote, "token").mockRejectedValue(new Error("offline"));
  const finish = Promise.withResolvers<void>();
  const blockers = Array.from({ length: diskSlots }, () => holdRead(content, finish.promise));
  try {
    await Promise.all(blockers.map((blocker) => blocker.started));
    vault.reads.length = 0;
    const stat = (await vault.statFile(path))!;
    const pending = device.change({
      operation: "modify",
      path,
      file: {
        stat,
        currentStat: () => vault.statFile(path),
        readBytes: () => vault.readBytes(path),
      },
    });
    await expect.poll(() => device.runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(0);
    expect(vault.reads).toEqual([]);
    vault.seedText(path, "edited while queued");
    finish.resolve();
    await pending;
    expect(vault.reads).toEqual([path]);
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toMatchObject([
      { dirty: true, pendingBaseRevision: 1, pendingV3: expect.any(Object) },
    ]);
    expect(device.runtime.admissionMetrics()?.stageTimings?.readAndHash.calls).toBe(2);
    expect(device.runtime.admissionMetrics()?.stageTimings?.cpu.calls).toBeGreaterThan(0);
    vault.seedFile("oversized.png", new Uint8Array(11 * 1024 ** 2));
    await device.runtime.reconcileOnce();
    expect(vault.reads).toContain("oversized.png");
    expect(token).not.toHaveBeenCalled();
    expect(device.errors).toEqual([]);
  } finally {
    finish.resolve();
    await Promise.all(blockers.map((blocker) => blocker.busy));
    token.mockRestore();
    await offline.close();
  }

  const next = await wasm(baseUrl, remote, vault, store);
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.listDirtyEntries(10)).toEqual([]);
  expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
  const peer = await wasm(baseUrl, remote);
  expect((await peer.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await peer.vault.readText(path)).toBe("edited while queued");
});

it("keeps a cancelled listing charged until it settles and never deletes from it", async () => {
  const { baseUrl, remote } = await setup();
  const { device, vault, store, content } = await wasm(baseUrl, remote);
  vault.seedText("keep.md", "original");
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  const listing = Promise.withResolvers<Awaited<ReturnType<typeof vault.listFiles>>>();
  const list = vi.spyOn(vault, "listFiles").mockReturnValueOnce(listing.promise);
  const finish = Promise.withResolvers<void>();
  const extra = Array.from({ length: diskSlots - 1 }, () => holdRead(content, finish.promise));
  await Promise.all(extra.map((blocker) => blocker.started));
  const scan = device.runtime.reconcileOnce();
  try {
    await expect.poll(() => list.mock.calls.length).toBeGreaterThan(0);
    device.runtime.stopAutoSync();
    await expect(scan).rejects.toThrow(/cancelled/i);
    const waits = device.runtime.admissionMetrics()!.admissionWaits;
    const read = vi.fn(async () => new Uint8Array(1));
    const hash = content.hashFile(1, read);
    await expect
      .poll(() => device.runtime.admissionMetrics()?.admissionWaits)
      .toBeGreaterThan(waits);
    expect(read).not.toHaveBeenCalled();
    listing.resolve([]);
    await hash;
    expect(read).toHaveBeenCalledOnce();
    expect(await store.listDirtyEntries(10)).toEqual([]);
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toHaveLength(1);
  } finally {
    listing.resolve([]);
    finish.resolve();
    await Promise.all(extra.map((blocker) => blocker.busy));
    list.mockRestore();
  }
});

it("discards a late missing result from a stopped watcher", async () => {
  const { baseUrl, remote } = await setup();
  const { device, vault, store } = await wasm(baseUrl, remote);
  const path = "keep.md";
  vault.seedText(path, "original");
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  const result = Promise.withResolvers<"missing">();
  const inspect = vi.fn(() => result.promise);
  const event = device.change({ operation: "watch", path, inspect });
  try {
    await expect.poll(() => inspect.mock.calls.length).toBe(1);
    device.runtime.stopAutoSync();
    await expect(event).rejects.toThrow(/cancelled/i);
  } finally {
    result.resolve("missing");
  }
  await device.runtime.drain();
  expect(await store.listDirtyEntries(10)).toEqual([]);
  expect(await vault.readText(path)).toBe("original");
});
