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

it("records creates and edits after upload and clears each record on acceptance", async () => {
  const { baseUrl, remote } = await setup();
  const peer = await wasm(baseUrl, remote);
  const { device, vault, store } = peer;
  vault.seedFile("fits.png", sample());
  vault.seedText("note.md", "independent");
  const reads = vi.spyOn(store, "readEntries");
  const transact = store.transactEntries.bind(store);
  const saved: string[] = [];
  vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
    transact(reads, (rows, hashes) => {
      const writes = decide(rows, hashes);
      for (const row of writes?.put ?? []) {
        expect(row).not.toHaveProperty("v3UploadAttempt");
        if (row.pendingMutationId) {
          expect(row).toHaveProperty("uploadCommitMutationId", row.pendingMutationId);
          expect(row.pendingHash).toBe(row.localHash);
          expect(row.pendingV3).toEqual(row.localV3);
          expect(row).not.toHaveProperty("queuedBlockMutationId");
        } else {
          expect(row).not.toHaveProperty("uploadCommitMutationId");
        }
        saved.push(`${row.localPath}:${row.baseRevision}` + (row.pendingMutationId ? " pending" : ""));
      }
      return writes;
    }));
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  // Owner reads can be batched across files. Count paths, not transactions.
  const owners = reads.mock.calls.flatMap(([lookups]) =>
    lookups.flatMap(query => query !== "all" && "remotePath" in query ? [query.remotePath] : []));
  expect(owners.sort()).toEqual(["fits.png", "note.md"]);
  expect(saved.sort()).toEqual(["fits.png:0 pending", "fits.png:1", "note.md:0 pending", "note.md:1"]);
  saved.length = 0;
  const [accepted] = await store.readEntries(["all"]);
  vault.seedText("note.md", "second", 2);
  await device.runtime.reconcileOnce();
  expect(await store.readEntries(["all"])).toEqual([accepted]);
  expect(await store.listDirtyEntries(10)).toHaveLength(1);
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(saved).toEqual(["note.md:1 pending", "note.md:2"]);
  expect(await store.listDirtyEntries(10)).toEqual([]);
  peer.check();
});

it("does not send a commit if its local record fails", async () => {
  const { baseUrl, remote } = await setup();
  const { device, vault, store } = await wasm(baseUrl, remote);
  vault.seedText("note.md", "local");
  const transact = store.transactEntries.bind(store);
  const failure = new Error("Failed to save upload commit");
  const stop = vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
    transact(reads, (rows, hashes) => {
      const writes = decide(rows, hashes);
      if (writes?.put.some(row => row.baseRevision === 0 && row.pendingV3)) throw failure;
      return writes;
    }));
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(false);
  expect(device.errors).toContain(failure);
  expect(device.network.uploads.length).toBeGreaterThan(0);
  expect(device.network.sent.some(text => JSON.parse(text).type === "commit_mutations")).toBe(false);
  expect(await store.readEntries(["all"])).toEqual([[]]);
  expect(await device.runtime.hasPendingMutations()).toBe(true);
  stop.mockRestore();
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.getCursor()).toBe(1);
  expect(await store.listDirtyEntries()).toEqual([]);
});

it.each(["declaration", "upload", "download"])("restarts a Wasm transfer after cancellation during %s", async phase => {
  const { baseUrl, remote } = await setup();
  const bytes = sample();
  const path = "fits.png";
  const sending = phase !== "download";
  if (!sending) {
    const sender = await wasm(baseUrl, remote);
    sender.vault.seedFile(path, bytes);
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    await sender.close();
  }

  const first = await wasm(baseUrl, remote);
  const { device, vault, store, budget } = first;
  if (sending) vault.seedFile(path, bytes);
  const stop = new Error("Cancelled adaptive transfer");
  const declarations: string[] = [];
  let cancelled = false;
  device.network.controls.afterResponse((input, reply) => {
    if (cancelled || reply.status !== 200) return;
    if (input.url.includes("/members/")) {
      declarations.push(input.url);
      if (phase !== "declaration") return;
    } else {
      if (phase === "declaration" || !input.url.includes("/objects/")) return;
      const body = sending ? input.body : reply.arrayBuffer;
      if (!(body instanceof ArrayBuffer) || body.byteLength <= MiB) return;
    }
    cancelled = true;
    budget.dispose(stop);
  });
  const result = await device.runtime.syncOnce(undefined);
  expect(cancelled).toBe(true);
  expect(result.complete).toBe(false);
  expect(device.errors.length).toBeGreaterThan(0);
  for (const error of device.errors) expect(error).toBe(stop);
  expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
  expect(await vault.exists(path)).toBe(sending);
  expect(device.network.sent.some(text => JSON.parse(text).type === "commit_mutations")).toBe(false);
  if (sending) expect(await store.readEntries(["all"])).toEqual([[]]);
  if (phase === "declaration") expect(device.network.uploads).toHaveLength(0);
  await first.close();

  const next = await wasm(baseUrl, remote, vault, store);
  next.device.network.controls.afterResponse((input, reply) => {
    if (input.url.includes("/members/") && reply.status === 200) declarations.push(input.url);
  });
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  if (sending) {
    expect(declarations).toHaveLength(2);
    expect(declarations[1]).not.toBe(declarations[0]);
    expect(next.device.network.uploads).toHaveLength(3);
    expect(next.device.network.uploads.some(body => body.length > MiB)).toBe(true);
  }
  next.check();
  expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
  expect(await store.listDirtyEntries(10)).toEqual([]);
  expect(digest(await vault.readBytes(path))).toBe(digest(bytes));
  await next.close();
});
