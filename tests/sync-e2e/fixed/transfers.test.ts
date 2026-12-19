import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { cli } from "./cli";
import { sample } from "../harness/sample";
import { digest, wasm } from "./wasm";

let server: TestServer;
let session: Awaited<ReturnType<typeof signUpSession>>;
beforeAll(async () => {
  server = await startServer("node");
  session = await signUpSession(server.baseUrl);
});
afterAll(async () => { await server?.close(); });

it("syncs a note within a 44 MiB budget during a 48 MiB CLI transfer and recovers both directions", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  if (!session.bearer) throw new Error("Missing local test session");
  const sender = await cli(server.baseUrl, session.bearer, remote.id);
  const receiver = await cli(server.baseUrl, session.bearer, remote.id);
  const original = await sender.seed();
  expect(await sender.sync(true)).toMatchObject({ pending: true, cursor: 0 });
  expect(await sender.sync()).toMatchObject({ pending: false, cursor: 2 });
  expect(await sender.digest()).toBe(original);
  expect(await receiver.sync(true)).toMatchObject({ cursor: 0 });
  expect(await receiver.note()).toBe("independent");
  await expect(receiver.digest()).rejects.toMatchObject({ code: "ENOENT" });
  expect(await receiver.sync()).toMatchObject({ pending: false, cursor: 2 });
  expect(await receiver.digest()).toBe(original);
  expect(await receiver.note()).toBe("independent");

  // The mobile peer can install sequence 1, but cannot buffer sequence 2.
  const mobile = await wasm(server.baseUrl, remote);
  await mobile.device.connect();
  await mobile.device.sync();
  mobile.check();
  expect(await mobile.vault.readText("note.md")).toBe("independent");
  expect(await mobile.vault.exists("large.png")).toBe(false);
  expect(await mobile.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
});

it("round-trips a Wasm manifest and note while deferring an oversized snapshot before reading", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
  const bytes = sample();
  await sender.device.connect();
  sender.vault.seedFile("large.png", new Uint8Array(11 * 1024 ** 2));
  sender.vault.seedFile("fits.png", bytes);
  sender.vault.seedText("note.md", "independent");
  await sender.device.runtime.reconcileOnce();
  await sender.device.sync();
  expect(sender.vault.reads).not.toContain("large.png");
  expect(await sender.vault.exists("large.png")).toBe(true);
  const [rows] = await sender.store.readEntries(["all"]);
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.baseV3?.contentRef?.rootKind)).toEqual(expect.arrayContaining(["block", "manifest"]));
  sender.check();
  await sender.close();
  const receiver = await wasm(server.baseUrl, remote);
  await receiver.device.connect();
  await receiver.device.sync();
  receiver.check();
  expect(await receiver.vault.readText("note.md")).toBe("independent");
  expect(digest(await receiver.vault.readBytes("fits.png"))).toBe(digest(bytes));
  expect(await receiver.vault.exists("large.png")).toBe(false);
  expect(await receiver.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
});

it("discards late Wasm block completions and restarts from the same store in both directions", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const bytes = sample();
  for (const upload of [true, false]) {
    const first = await wasm(server.baseUrl, remote);
    const { device, vault, store, budget } = first;
    if (upload) vault.seedFile("fits.png", bytes);
    const http = device.network.httpClient;
    const request = http.request.bind(http);
    const stop = new Error("Cancelled fixed transfer");
    let cancelled = false;
    http.request = async input => {
      const reply = await request(input);
      if (!cancelled && input.url.includes("/objects/") && reply.status === 200 &&
          (upload ? input.body instanceof ArrayBuffer && input.body.byteLength > 1024 ** 2
            : (reply.arrayBuffer?.byteLength ?? 0) > 1024 ** 2)) {
        cancelled = true;
        budget.dispose(stop);
      }
      return reply;
    };
    const result = await device.runtime.syncOnce(undefined);
    expect(cancelled).toBe(true);
    expect(result.complete).toBe(false);
    expect(device.errors.length).toBeGreaterThan(0);
    for (const error of device.errors) expect(error).toBe(stop);
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
    expect(await vault.exists("fits.png")).toBe(upload);
    expect(device.network.sent.some(text => JSON.parse(text).type === "commit_mutations")).toBe(false);
    await first.close();

    const next = await wasm(server.baseUrl, remote, vault, store);
    expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
    next.check();
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
    expect(await store.listDirtyEntries(10)).toEqual([]);
    expect(digest(await vault.readBytes("fits.png"))).toBe(digest(bytes));
    await next.close();
  }
});

it("rechecks a growing queued event and preserves the offline v3 draft across restart", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const first = await wasm(server.baseUrl, remote);
  const { vault, store } = first;
  const path = "note.md";
  vault.seedText(path, "base");
  expect((await first.device.runtime.syncOnce(undefined)).complete).toBe(true);
  await first.close();

  const offline = await wasm(server.baseUrl, remote, vault, store);
  const { device, content } = offline;
  const token = vi.spyOn(remote, "token").mockRejectedValue(new Error("offline"));
  const finish = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const busy = content.hashFile(1, async () => {
    started.resolve();
    await finish.promise;
    return new Uint8Array(1);
  });
  try {
    await Promise.race([started.promise, busy]);
    vault.reads.length = 0;
    const stat = (await vault.statFile(path))!;
    const pending = device.change({
      operation: "modify", path,
      file: { stat, currentStat: () => vault.statFile(path), readBytes: () => vault.readBytes(path) },
    });
    await expect.poll(() => device.runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(0);
    expect(vault.reads).toEqual([]);
    vault.seedText(path, "edited while queued");
    finish.resolve();
    await pending;
    expect(vault.reads).toEqual([path]);
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toMatchObject([{ dirty: true, pendingBaseRevision: 1, pendingV3: expect.any(Object) }]);
    expect(device.runtime.admissionMetrics()?.stageTimings?.readAndHash.calls).toBe(2);
    expect(device.runtime.admissionMetrics()?.stageTimings?.cpu.calls).toBeGreaterThan(0);
    vault.seedFile("oversized.png", new Uint8Array(11 * 1024 ** 2));
    await device.runtime.reconcileOnce();
    expect(vault.reads).not.toContain("oversized.png");
    expect(token).not.toHaveBeenCalled();
    expect(device.errors).toEqual([]);
  } finally {
    finish.resolve();
    await busy;
    token.mockRestore();
    await offline.close();
  }

  const next = await wasm(server.baseUrl, remote, vault, store);
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.listDirtyEntries(10)).toEqual([]);
  expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
  const peer = await wasm(server.baseUrl, remote);
  expect((await peer.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await peer.vault.readText(path)).toBe("edited while queued");
});

it("keeps a cancelled listing charged until it settles and never deletes from it", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const { device, vault, store, content } = await wasm(server.baseUrl, remote);
  vault.seedText("keep.md", "original");
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  const listing = Promise.withResolvers<Awaited<ReturnType<typeof vault.listFiles>>>();
  const list = vi.spyOn(vault, "listFiles").mockReturnValueOnce(listing.promise);
  const scan = device.runtime.reconcileOnce();
  try {
    await expect.poll(() => list.mock.calls.length).toBeGreaterThan(0);
    device.runtime.stopAutoSync();
    await expect(scan).rejects.toThrow(/cancelled/i);
    const waits = device.runtime.admissionMetrics()!.admissionWaits;
    const read = vi.fn(async () => new Uint8Array(1));
    const hash = content.hashFile(1, read);
    await expect.poll(() => device.runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(waits);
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
    list.mockRestore();
  }
});

it("discards a late missing result from a stopped watcher", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const { device, vault, store } = await wasm(server.baseUrl, remote);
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
