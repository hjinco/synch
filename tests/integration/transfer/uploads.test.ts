import { Buffer } from "node:buffer";
import { expect, it, vi } from "bun:test";
import { cli } from "../../harness/clients/cli";
import { sample } from "../../harness/sample";
import { digest, wasm } from "../../harness/wasm";
import { MiB, scratch, transferFixture } from "./fixture";

const setup = transferFixture();

it("syncs a note within a 44 MiB budget during a 48 MiB CLI transfer and recovers both directions", async () => {
  const { baseUrl, remote, bearer } = await setup();
  if (!bearer) throw new Error("Missing local test session");
  const sender = await cli(baseUrl, bearer, remote.id);
  const receiver = await cli(baseUrl, bearer, remote.id);
  const original = await sender.seed();
  const interrupted = await sender.sync(true);
  expect(interrupted).toMatchObject({ pending: true, cursor: 0 });
  // Positive control for the same counters checked by isolated pulls.
  expect(interrupted.uploads).toBeGreaterThan(0);
  expect(interrupted.commits).toBeGreaterThan(0);
  expect(await sender.sync()).toMatchObject({ pending: false, cursor: 2 });
  expect(await sender.digest()).toBe(original);
  expect(await receiver.sync(true)).toMatchObject({ cursor: 0 });
  expect(await receiver.note()).toBe("independent");
  await expect(receiver.digest()).rejects.toMatchObject({ code: "ENOENT" });
  expect(await receiver.sync()).toMatchObject({ pending: false, cursor: 2 });
  expect(await receiver.digest()).toBe(original);
  expect(await receiver.note()).toBe("independent");

  // Exhaust space at admission, partway through a later block and before
  // installation. No failure can publish a prefix or skip sequence 2.
  const constrained = await cli(baseUrl, bearer, remote.id);
  for (const when of ["open", "append", "install"] as const) {
    expect(await constrained.sync(false, when)).toMatchObject({ cursor: 1 });
    expect(await constrained.note()).toBe("independent");
    await expect(constrained.digest()).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(await constrained.sync()).toMatchObject({ pending: false, cursor: 2 });
  expect(await constrained.digest()).toBe(original);

  // The output and its verification copy exceed the mobile ceiling.
  const mobile = await wasm(baseUrl, remote);
  await mobile.device.connect();
  await mobile.device.sync();
  mobile.check(scratch + 2 * 48 * MiB - 64 * MiB);
  expect(await mobile.vault.readText("note.md")).toBe("independent");
  expect(digest(await mobile.vault.readBytes("large.png"))).toBe(original);
  expect(await mobile.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
});

it("round-trips a Wasm manifest and note alongside an exclusive upload", async () => {
  const { baseUrl, remote } = await setup();
  const sender = await wasm(baseUrl, remote);
  const bytes = sample();
  await sender.device.connect();
  sender.vault.seedFile("large.png", new Uint8Array(11 * 1024 ** 2));
  sender.vault.seedFile("fits.png", bytes);
  sender.vault.seedText("note.md", "independent");
  await sender.device.runtime.reconcileOnce();
  await sender.device.sync();
  expect(sender.vault.reads).toContain("large.png");
  expect(await sender.vault.exists("large.png")).toBe(true);
  const [rows] = await sender.store.readEntries(["all"]);
  expect(rows).toHaveLength(3);
  expect(rows.map(row => row.baseV3?.contentRef?.rootKind)).toEqual(expect.arrayContaining(["block", "manifest"]));
  sender.check();
  await sender.close();
  const receiver = await wasm(baseUrl, remote);
  await receiver.device.connect();
  await receiver.device.sync();
  receiver.check();
  expect(await receiver.vault.readText("note.md")).toBe("independent");
  expect(digest(await receiver.vault.readBytes("fits.png"))).toBe(digest(bytes));
  expect(digest(await receiver.vault.readBytes("large.png"))).toBe(digest(new Uint8Array(11 * MiB)));
  expect(await receiver.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
});

it.each(["Uint8Array", "Buffer"])("isolates a Wasm upload if the vault reuses a %s during key derivation", async kind => {
  const { baseUrl, remote } = await setup();
  const sender = await wasm(baseUrl, remote);
  const path = "shared.md";
  const original = new TextEncoder().encode("immutable note");
  sender.vault.seedFile(path, original);
  const read = sender.vault.readBytes.bind(sender.vault);
  let scratch: Uint8Array | undefined;
  const borrow = vi.spyOn(sender.vault, "readBytes").mockImplementation(async name => {
    const bytes = await read(name);
    if (name !== path) return bytes;
    const buffer = kind === "Buffer" ? Buffer.alloc(bytes.length) : new Uint8Array(bytes.length);
    buffer.set(bytes);
    scratch = buffer;
    return buffer;
  });
  let reused = false;
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle);
  const delayed = vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(async (...args) => {
    const key = await derive(...args);
    const plan = args[0];
    if (scratch && typeof plan === "object" && "info" in plan && plan.info instanceof Uint8Array
        && new TextDecoder().decode(plan.info).startsWith("synch:v3:block:")) {
      scratch.fill(0);
      reused = true;
    }
    return key;
  });
  try {
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    expect(reused).toBe(true);
    sender.check();
  } finally {
    delayed.mockRestore();
    borrow.mockRestore();
    await sender.close();
  }
  const receiver = await wasm(baseUrl, remote);
  expect((await receiver.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await receiver.vault.readBytes(path)).toEqual(original);
  receiver.check();
});

it("keeps a note moving when the manifest journal runs out of space", async () => {
  const { baseUrl, remote } = await setup();
  const peer = await wasm(baseUrl, remote);
  const { device, vault, store } = peer;
  vault.seedFile("fits.png", sample());
  vault.seedText("note.md", "independent");
  const fault = vi.spyOn(store, "writeUploadPart").mockRejectedValue(new DOMException("full", "QuotaExceededError"));
  await device.runtime.syncOnce(undefined);
  expect(fault).toHaveBeenCalled();
  fault.mockRestore();
  peer.check();
  const [rows] = await store.readEntries(["all"]);
  expect(rows.find(row => row.localPath === "note.md")?.pendingStatus).toBeUndefined();
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ localPath: "fits.png", pendingStatus: "pending" }),
    expect.objectContaining({ localPath: "note.md", baseRevision: 1 }),
  ]));
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.listDirtyEntries(10)).toEqual([]);
  peer.check();
});

it("persists an unsent attempt before the Wasm snapshot and replans a later save on restart", async () => {
  const { baseUrl, remote } = await setup();
  const first = await wasm(baseUrl, remote);
  const { vault, store } = first;
  const path = "fits.png";
  const bytes = sample();
  vault.seedFile(path, bytes);
  const read = vault.readBytes.bind(vault);
  const interrupt = vi.spyOn(vault, "readBytes").mockImplementation(async name => {
    const [rows] = await store.readEntries(["all"]);
    if (rows.some(row => row.localPath === path && "v3UploadAttempt" in row)) {
      first.budget.dispose(new Error("Interrupted upload scan"));
    }
    return read(name);
  });
  expect((await first.device.runtime.syncOnce(undefined)).complete).toBe(false);
  interrupt.mockRestore();
  const [[attempt]] = await store.readEntries(["all"]);
  expect(attempt).toMatchObject({
    localPath: path, pendingStatus: "pending", baseRevision: 0, pendingHash: digest(bytes),
    queuedBlockMutationId: attempt.pendingMutationId,
    v3UploadAttempt: { operation: attempt.pendingMutationId, partition: 1 },
  });
  expect(first.device.network.uploads).toHaveLength(0);
  await first.close();
  const changed = bytes.slice();
  changed[0] ^= 1;
  vault.seedFile(path, changed);
  const next = await wasm(baseUrl, remote, vault, store);
  expect((await next.device.runtime.syncOnce(undefined)).complete, String(next.device.errors)).toBe(true);
  const [[synced]] = await store.readEntries(["all"]);
  expect(synced.pendingStatus).toBeUndefined();
  expect(synced).toMatchObject({ baseRevision: 1, baseHash: digest(changed) });
  expect(synced).not.toHaveProperty("v3UploadAttempt");
  next.check();
  const receiver = await wasm(baseUrl, remote);
  expect((await receiver.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(digest(await receiver.vault.readBytes(path))).toBe(digest(changed));
});

it("replays the same declaration after losing the server reply before the first PUT", async () => {
  const { baseUrl, remote } = await setup();
  const first = await wasm(baseUrl, remote);
  first.vault.seedFile("fits.png", sample());
  const declarations: unknown[] = [];
  function observe(peer: typeof first) {
    peer.device.network.controls.afterResponse((input, reply) => {
      if (input.url.includes("/members/") && reply.status === 200) {
        declarations.push({ url: input.url, body: input.body });
        if (peer === first) peer.budget.dispose(new Error("Lost declaration reply"));
      }
    });
  }
  observe(first);
  expect((await first.device.runtime.syncOnce(undefined)).complete).toBe(false);
  expect(declarations).toHaveLength(1);
  expect(first.device.network.uploads).toHaveLength(0);
  await first.close();
  const next = await wasm(baseUrl, remote, first.vault, first.store);
  observe(next);
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(declarations).toHaveLength(2);
  expect(declarations[1]).toEqual(declarations[0]);
  expect(await next.store.listDirtyEntries(10)).toEqual([]);
  next.check();
});

it("discards late Wasm block completions and restarts from the same store in both directions", async () => {
  const { baseUrl, remote } = await setup();
  const bytes = sample();
  for (const upload of [true, false]) {
    const first = await wasm(baseUrl, remote);
    const { device, vault, store, budget } = first;
    if (upload) vault.seedFile("fits.png", bytes);
    const stop = new Error("Cancelled adaptive transfer");
    let cancelled = false;
    device.network.controls.afterResponse((input, reply) => {
      if (!cancelled && input.url.includes("/objects/") && reply.status === 200 &&
          (upload ? input.body instanceof ArrayBuffer && input.body.byteLength > 1024 ** 2
            : (reply.arrayBuffer?.byteLength ?? 0) > 1024 ** 2)) {
        cancelled = true;
        budget.dispose(stop);
      }
    });
    const result = await device.runtime.syncOnce(undefined);
    expect(cancelled).toBe(true);
    expect(result.complete).toBe(false);
    expect(device.errors.length).toBeGreaterThan(0);
    for (const error of device.errors) expect(error).toBe(stop);
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
    expect(await vault.exists("fits.png")).toBe(upload);
    expect(device.network.sent.some(text => JSON.parse(text).type === "commit_mutations")).toBe(false);
    await first.close();

    const next = await wasm(baseUrl, remote, vault, store);
    expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
    if (upload) {
      // The first PUT reached the server before cancellation. A cold restart
      // needs only the seven-byte tail and the manifest, never the large block.
      expect(next.device.network.uploads).toHaveLength(2);
      expect(next.device.network.uploads.every(body => body.length < 1024)).toBe(true);
    }
    next.check();
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
    expect(await store.listDirtyEntries(10)).toEqual([]);
    expect(digest(await vault.readBytes("fits.png"))).toBe(digest(bytes));
    await next.close();
  }
});
