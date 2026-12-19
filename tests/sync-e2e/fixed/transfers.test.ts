import { afterAll, beforeAll, expect, it } from "vitest";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { cli } from "./cli";
import { digest, sample, wasm } from "./wasm";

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
