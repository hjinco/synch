import { seedLegacy } from "./legacy";
import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { cli } from "./cli";
import { sample } from "../harness/sample";
import { digest, SnapshotVault, wasm } from "./wasm";

const MiB = 1024 ** 2;
const scratch = 36 * MiB - 4 * (8 * MiB + 32);
let server: TestServer;
let session: Awaited<ReturnType<typeof signUpSession>>;
beforeAll(async () => {
  server = await startServer("self-host");
  session = await signUpSession(server.baseUrl);
});
afterAll(async () => {
  await server?.close();
});

it("syncs a note within a 44 MiB budget during a 48 MiB CLI transfer and recovers both directions", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  if (!session.bearer) throw new Error("Missing local test session");
  const sender = await cli(server.baseUrl, session.bearer, remote.id);
  const receiver = await cli(server.baseUrl, session.bearer, remote.id);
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
  const constrained = await cli(server.baseUrl, session.bearer, remote.id);
  for (const when of ["open", "append", "install"] as const) {
    expect(await constrained.sync(false, when)).toMatchObject({ cursor: 1 });
    expect(await constrained.note()).toBe("independent");
    await expect(constrained.digest()).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(await constrained.sync()).toMatchObject({ pending: false, cursor: 2 });
  expect(await constrained.digest()).toBe(original);

  // The output and its verification copy exceed the mobile ceiling.
  const mobile = await wasm(server.baseUrl, remote);
  await mobile.device.connect();
  await mobile.device.sync();
  mobile.check(scratch + 2 * 48 * MiB - 64 * MiB);
  expect(await mobile.vault.readText("note.md")).toBe("independent");
  expect(digest(await mobile.vault.readBytes("large.png"))).toBe(original);
  expect(await mobile.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
});

it("round-trips a Wasm manifest and note alongside an exclusive upload", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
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
  expect(rows.map((row) => row.baseV3?.contentRef?.rootKind)).toEqual(
    expect.arrayContaining(["block", "manifest"]),
  );
  sender.check();
  await sender.close();
  const receiver = await wasm(server.baseUrl, remote);
  await receiver.device.connect();
  await receiver.device.sync();
  receiver.check();
  expect(await receiver.vault.readText("note.md")).toBe("independent");
  expect(digest(await receiver.vault.readBytes("fits.png"))).toBe(digest(bytes));
  expect(digest(await receiver.vault.readBytes("large.png"))).toBe(
    digest(new Uint8Array(11 * MiB)),
  );
  expect(await receiver.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
});

it("keeps a note moving when the manifest journal runs out of space", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const peer = await wasm(server.baseUrl, remote);
  const { device, vault, store } = peer;
  vault.seedFile("fits.png", sample());
  vault.seedText("note.md", "independent");
  const fault = vi
    .spyOn(store, "writeUploadPart")
    .mockRejectedValue(new DOMException("full", "QuotaExceededError"));
  await device.runtime.syncOnce(undefined);
  expect(fault).toHaveBeenCalled();
  fault.mockRestore();
  peer.check();
  const [rows] = await store.readEntries(["all"]);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ localPath: "fits.png", dirty: true }),
      expect.objectContaining({ localPath: "note.md", dirty: false, baseRevision: 1 }),
    ]),
  );
  expect((await device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.listDirtyEntries(10)).toEqual([]);
  peer.check();
});

it("persists an unsent attempt before the Wasm snapshot and replans a later save on restart", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const first = await wasm(server.baseUrl, remote);
  const { vault, store } = first;
  const path = "fits.png";
  const bytes = sample();
  vault.seedFile(path, bytes);
  const read = vault.readBytes.bind(vault);
  const interrupt = vi.spyOn(vault, "readBytes").mockImplementation(async (name) => {
    const [rows] = await store.readEntries(["all"]);
    if (rows.some((row) => row.localPath === path && "v3UploadAttempt" in row)) {
      first.budget.dispose(new Error("Interrupted upload scan"));
    }
    return read(name);
  });
  expect((await first.device.runtime.syncOnce(undefined)).complete).toBe(false);
  interrupt.mockRestore();
  const [[attempt]] = await store.readEntries(["all"]);
  expect(attempt).toMatchObject({
    localPath: path,
    dirty: true,
    baseRevision: 0,
    pendingHash: digest(bytes),
    queuedBlockMutationId: attempt.pendingMutationId,
    v3UploadAttempt: { operation: attempt.pendingMutationId, partition: 1 },
  });
  expect(first.device.network.uploads).toHaveLength(0);
  await first.close();
  const changed = bytes.slice();
  changed[0] ^= 1;
  vault.seedFile(path, changed);
  const next = await wasm(server.baseUrl, remote, vault, store);
  expect((await next.device.runtime.syncOnce(undefined)).complete, String(next.device.errors)).toBe(
    true,
  );
  const [[synced]] = await store.readEntries(["all"]);
  expect(synced).toMatchObject({ baseRevision: 1, baseHash: digest(changed), dirty: false });
  expect(synced).not.toHaveProperty("v3UploadAttempt");
  next.check();
  const receiver = await wasm(server.baseUrl, remote);
  expect((await receiver.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(digest(await receiver.vault.readBytes(path))).toBe(digest(changed));
});

it("replays the same declaration after losing the server reply before the first PUT", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const first = await wasm(server.baseUrl, remote);
  first.vault.seedFile("fits.png", sample());
  const declarations: unknown[] = [];
  function observe(peer: typeof first) {
    const http = peer.device.network.httpClient;
    const request = http.request.bind(http);
    http.request = async (input) => {
      const reply = await request(input);
      if (input.url.includes("/members/") && reply.status === 200) {
        declarations.push({ url: input.url, body: input.body });
        if (peer === first) peer.budget.dispose(new Error("Lost declaration reply"));
      }
      return reply;
    };
  }
  observe(first);
  expect((await first.device.runtime.syncOnce(undefined)).complete).toBe(false);
  expect(declarations).toHaveLength(1);
  expect(first.device.network.uploads).toHaveLength(0);
  await first.close();
  const next = await wasm(server.baseUrl, remote, first.vault, first.store);
  observe(next);
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(declarations).toHaveLength(2);
  expect(declarations[1]).toEqual(declarations[0]);
  expect(await next.store.listDirtyEntries(10)).toEqual([]);
  next.check();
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
    http.request = async (input) => {
      const reply = await request(input);
      if (
        !cancelled &&
        input.url.includes("/objects/") &&
        reply.status === 200 &&
        (upload
          ? input.body instanceof ArrayBuffer && input.body.byteLength > 1024 ** 2
          : (reply.arrayBuffer?.byteLength ?? 0) > 1024 ** 2)
      ) {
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
    expect(device.network.sent.some((text) => JSON.parse(text).type === "commit_mutations")).toBe(
      false,
    );
    await first.close();

    const next = await wasm(server.baseUrl, remote, vault, store);
    expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
    if (upload) {
      // The first PUT reached the server before cancellation. A cold restart
      // needs only the seven-byte tail and the manifest, never the large block.
      expect(next.device.network.uploads).toHaveLength(2);
      expect(next.device.network.uploads.every((body) => body.length < 1024)).toBe(true);
    }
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
    await busy;
    token.mockRestore();
    await offline.close();
  }

  const next = await wasm(server.baseUrl, remote, vault, store);
  expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(await store.listDirtyEntries(10)).toEqual([]);
  expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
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

it.each(["complete", "partial", "edited", "omitted", "superseded"])(
  "rechecks the %s destination after an ambiguous Wasm copy",
  async (outcome) => {
    const remote = await createVault(server.baseUrl, session.cookie);
    const sender = await wasm(server.baseUrl, remote);
    const path = "copy.md";
    const text = "uploaded";
    sender.vault.seedText(path, text);
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    const first = await wasm(server.baseUrl, remote);
    const { vault, store } = first;
    const live = outcome === "partial" ? "up" : outcome === "edited" ? "new edit" : text;
    const copy = vi.spyOn(vault, "writeBytesIfAbsent").mockImplementationOnce(async (dest) => {
      vault.seedText(dest, live);
      const interrupted = new Error("Copy interrupted");
      first.budget.dispose(interrupted);
      throw interrupted;
    });
    await first.device.runtime.syncOnce(undefined);
    expect(copy).toHaveBeenCalledOnce();
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
    await first.close();

    // The installation journal can outlive the incremental listing.
    const superseded = outcome === "superseded";
    if (superseded) {
      await sender.device.write(path, "latest");
      expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
      Object.assign(vault, {
        blockWrites: { create: true, replaceText: true },
        canCompareTextForWrite: () => true,
        writeTextIfUnchanged: async (name: string, expected: string, replacement: string) => {
          if ((await vault.readText(name)) !== expected) return false;
          await vault.writeText(name, replacement);
          return true;
        },
      });
    }
    await sender.close();
    const head = superseded ? 2 : 1;
    if (outcome === "omitted" || superseded) await store.setCursor(head);
    const next = await wasm(server.baseUrl, remote, vault, store);
    await next.device.runtime.syncOnce(undefined);
    expect(copy).toHaveBeenCalledOnce();
    expect(await vault.readText(path)).toBe(superseded ? "latest" : live);
    const revision = live === text ? head : 0;
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: revision });
    const [rows] = await store.readEntries(["all"]);
    expect(rows).toMatchObject([{ baseRevision: revision, remoteRevision: head }]);
    expect(next.device.network.uploads).toHaveLength(0);
  },
);

it("passes the admitted size and revision to the verified Wasm move callback", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
  sender.vault.seedText("a.md", "note");
  await sender.device.runtime.syncOnce(undefined);
  const vault = new SnapshotVault();
  const move = vi.fn(
    async (from: string, to: string | null, _hash: string, _limit: number, _operation: string) => {
      if (to === null) await vault.remove(from);
      else await vault.rename(from, to);
      return true;
    },
  );
  Object.assign(vault, {
    blockWrites: { create: true, rename: true, remove: true },
    moveVerifiedFile: move,
  });
  const reader = await wasm(server.baseUrl, remote, vault);
  await reader.device.runtime.syncOnce(undefined);
  await sender.device.rename("a.md", "b.md");
  await sender.device.runtime.syncOnce(undefined);
  await reader.device.runtime.syncOnce(undefined);
  expect(await vault.readText("b.md")).toBe("note");
  await sender.device.remove("b.md");
  await sender.device.runtime.syncOnce(undefined);
  await reader.device.runtime.syncOnce(undefined);
  const hash = digest(new TextEncoder().encode("note"));
  expect(move.mock.calls).toEqual([
    ["a.md", "b.md", hash, 4, expect.stringMatching(/-2$/)],
    ["b.md", null, hash, 4, expect.stringMatching(/-3$/)],
  ]);
  expect(await vault.exists("b.md")).toBe(false);
  expect(await reader.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
});

it.each([1, 8 * MiB + 1])(
  "keeps an external save after a %i-byte conditional replacement",
  async (length) => {
    const remote = await createVault(server.baseUrl, session.cookie);
    const sender = await wasm(server.baseUrl, remote);
    sender.vault.seedText("a.md", "long base");
    await sender.device.runtime.syncOnce(undefined);
    const vault = new SnapshotVault();
    const replace = vi.fn(async (path: string, previous: string, next: string) => {
      expect(previous).toBe("long base");
      await vault.writeText(path, next);
      await vault.writeText(path, "edit");
      return true;
    });
    Object.assign(vault, {
      blockWrites: { create: true, replaceText: true },
      canCompareTextForWrite: () => true,
      writeTextIfUnchanged: replace,
    });
    const limit = 32 * MiB;
    const reader = await wasm(server.baseUrl, remote, vault, undefined, limit);
    await reader.device.runtime.syncOnce(undefined);
    await sender.device.write("a.md", "x".repeat(length));
    await sender.device.runtime.syncOnce(undefined);
    await reader.device.runtime.syncOnce(undefined);
    expect(replace).toHaveBeenCalledOnce();
    reader.check(length > 8 * MiB ? 36 * MiB + length - limit : 0);
    expect(await vault.readText("a.md")).toBe("edit");
    expect(await reader.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
    const [rows] = await reader.store.readEntries(["all"]);
    expect(rows).toMatchObject([{ baseRevision: 1, remoteRevision: 2 }]);
  },
);

it("installs large original v2 envelopes over v3 on both Wasm and CLI", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  if (!session.bearer) throw new Error("Missing local test session");
  const note = new TextEncoder().encode("before cutover");
  const large = new Uint8Array(10 * MiB).fill(73);
  await seedLegacy(server.baseUrl, remote, { "note.md": note, "large.png": large });
  const mobile = await wasm(server.baseUrl, remote);
  const urls: string[] = [];
  const http = mobile.device.network.httpClient;
  const send = http.request.bind(http);
  http.request = async (input) => {
    urls.push(input.url);
    return send(input);
  };
  await mobile.device.connect();
  await mobile.device.sync();
  mobile.check();
  expect(await mobile.vault.readText("note.md")).toBe("before cutover");
  expect(digest(await mobile.vault.readBytes("large.png"))).toBe(digest(large));
  expect(await mobile.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
  expect(urls.some((url) => url.includes("/blobs/"))).toBe(false);
  const objects = urls.filter((url) => url.includes("/objects/"));
  expect(objects).toHaveLength(2);
  expect([...new URL(objects[0]).searchParams.keys()].sort()).toEqual(["entryId", "revision"]);
  const receiver = await cli(server.baseUrl, session.bearer, remote.id);
  expect(await receiver.sync()).toMatchObject({ cursor: 2 });
  expect(await receiver.note()).toBe("before cutover");
  expect(await receiver.digest()).toBe(digest(large));
});

it("restarts a cancelled whole GET and rejects a damaged final tag before installing", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const bytes = new Uint8Array(8 * MiB + 1).fill(43);
  const limit = 16 * MiB;
  await seedLegacy(server.baseUrl, remote, { "fits.png": bytes });
  const first = await wasm(server.baseUrl, remote, undefined, undefined, limit);
  const { vault, store } = first;
  const urls: string[] = [];
  for (const failure of ["cancel", "tag", null]) {
    const before = urls.length;
    const peer =
      failure === "cancel" ? first : await wasm(server.baseUrl, remote, vault, store, limit);
    const http = peer.device.network.httpClient;
    const request = http.request.bind(http);
    http.request = async (input) => {
      const reply = await request(input);
      if (input.url.includes("/objects/") && reply.status === 200) {
        urls.push(input.url);
        if (failure === "cancel") peer.budget.dispose(new Error("Cancelled whole download"));
        if (failure === "tag") {
          const body = new Uint8Array(reply.arrayBuffer!);
          body[body.length - 1] ^= 1;
        }
      }
      return reply;
    };
    const result = await peer.device.runtime.syncOnce(undefined);
    // A failed pull may retry the same revision in this drain.
    expect(urls.length - before).toBeGreaterThanOrEqual(1);
    expect(urls.length - before).toBeLessThanOrEqual(failure === "tag" ? 2 : 1);
    expect(result.complete).toBe(failure === null);
    expect(await vault.exists("fits.png")).toBe(failure === null);
    expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: failure ? 0 : 1 });
    if (!failure) peer.check(scratch + 2 * (bytes.length + 33) + bytes.length - limit);
    await peer.close();
  }
  expect(new Set(urls).size).toBe(1);
  expect(digest(await vault.readBytes("fits.png"))).toBe(digest(bytes));
});

it("holds a cancelled whole download until the WebCrypto operation settles", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const bytes = new TextEncoder().encode("still verifying");
  await seedLegacy(server.baseUrl, remote, { "note.md": bytes });
  const peer = await wasm(server.baseUrl, remote);
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  const delayed = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    if (args[2].byteLength === bytes.length + 16) {
      pending.resolve();
      await release.promise;
    }
    return decrypt(...args);
  });
  try {
    const sync = peer.device.runtime.syncOnce(undefined);
    await Promise.race([
      pending.promise,
      sync.then(() => {
        throw new Error("No legacy verification");
      }),
    ]);
    peer.budget.dispose(new Error("Cancel during WebCrypto"));
    expect((await sync).complete).toBe(false);
    expect((peer.budget as typeof peer.budget & { isIdle(): boolean }).isIdle()).toBe(false);
    expect(await peer.vault.exists("note.md")).toBe(false);
  } finally {
    release.resolve();
    delayed.mockRestore();
    await peer.close();
  }
  expect(await peer.vault.exists("note.md")).toBe(false);
});

it("prices an exclusive Markdown replacement from the larger installed base and verifies the smaller result", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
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
  const initial = await wasm(server.baseUrl, remote, vault);
  expect((await initial.device.runtime.syncOnce(undefined)).complete).toBe(true);
  expect(digest(await vault.readBytes("a.md"))).toBe(digest(base));
  initial.check();
  await initial.close();
  await sender.device.write("a.md", "x");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  const limit = 32 * MiB;
  const reader = await wasm(server.baseUrl, remote, vault, initial.store, limit);
  expect((await reader.device.runtime.syncOnce(undefined)).complete).toBe(true);
  reader.check(scratch + 3 + 5 * base.length - limit);
  expect(replace).toHaveBeenCalledOnce();
  expect(await vault.readText("a.md")).toBe("x");
  expect(await reader.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
});

it.each(["original", "replacement"])(
  "defers a string allocation failure for the %s without pinning a stale manifest",
  async (side) => {
    const remote = await createVault(server.baseUrl, session.cookie);
    const sender = await wasm(server.baseUrl, remote);
    const original = "a".repeat(1729);
    sender.vault.seedText("a.md", original);
    expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
    const reader = await wasm(server.baseUrl, remote);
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

it("previews a retained whole revision after conversion without changing the current file", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const path = "older.md";
  await seedLegacy(server.baseUrl, remote, { [path]: new TextEncoder().encode("original") });
  const { device, vault, store } = await wasm(server.baseUrl, remote);
  await device.connect();
  await device.sync();
  vault.seedText(path, "new version");
  await device.runtime.reconcileOnce();
  await device.sync();
  const before = await store.readSyncConnection();
  const page = await device.runtime.listEntryVersionsForPath(path, null, 25);
  const version = page!.versions.find((v) => v.sourceRevision === 1)!;
  expect(version).toMatchObject({
    reason: "auto",
    sourceRevision: 1,
    contentRef: { rootKind: "whole" },
    rootCipherBytes: 41,
  });
  const preview = (sourceRevision: number) =>
    device.runtime.previewEntryVersionForPath(path, { ...version, sourceRevision });
  await expect(preview(2)).rejects.toBeDefined();
  await expect(preview(1)).resolves.toMatchObject({
    status: "text",
    path,
    text: "original",
    reason: "auto",
  });
  expect(await vault.readText(path)).toBe("new version");
  expect(await store.readSyncConnection()).toEqual(before);
});

it.each([100, 8 * MiB + 1])(
  "previews a deleted v3 revision of %i bytes after a constrained restart",
  async (size) => {
    const remote = await createVault(server.baseUrl, session.cookie);
    const path = "deleted.md";
    const text = "a".repeat(size);
    const first = await wasm(server.baseUrl, remote);
    first.vault.seedText(path, text);
    await first.device.connect();
    await first.device.runtime.reconcileOnce();
    await first.device.sync();
    await first.device.remove(path);
    await first.device.sync();
    const page = await first.device.runtime.listDeletedEntries(null, 25);
    expect(page.entries).toMatchObject([{ path }]);
    const id = page.entries[0].entryId;
    await first.close();
    const small = await wasm(server.baseUrl, remote, first.vault, first.store, 10 * MiB);
    await small.device.connect();
    await expect(small.device.runtime.previewDeletedEntry(id, path)).rejects.toThrow(
      /memory budget/,
    );
    await small.close();
    const next = await wasm(server.baseUrl, remote, first.vault, first.store, 112 * MiB);
    await next.device.connect();
    const preview = await next.device.runtime.previewDeletedEntry(id, path);
    expect(preview.status === "text" && preview.text === text).toBe(true);
    expect(await first.vault.exists(path)).toBe(false);
  },
);

it.each(["quota", "temporary"])(
  "reports a %s rejection without losing the staged v3 upload",
  async (fault) => {
    const remote = await createVault(server.baseUrl, session.cookie);
    const peer = await wasm(server.baseUrl, remote);
    const { device, vault, store } = peer;
    vault.seedText("retry.md", "keep");
    const events = vi.spyOn(device.diagnostics, "record");
    const http = device.network.httpClient;
    const request = http.request.bind(http);
    let failures = 0;
    http.request = async (input) => {
      if (input.method === "PUT" && input.body instanceof ArrayBuffer && !failures) {
        failures++;
        const json = { error: fault === "quota" ? "quota_exceeded" : "unavailable" };
        return { status: fault === "quota" ? 413 : 503, json, text: JSON.stringify(json) };
      }
      return request(input);
    };
    const result = await device.runtime.syncOnce(undefined);
    expect(failures).toBe(1);
    expect(result.complete).toBe(false);
    const signals = events.mock.calls
      .map(([event]) => event)
      .filter((e) => e.type === "retry_scheduled" || e.type === "storage_quota_exceeded");
    expect(signals).toEqual(
      fault === "quota"
        ? [{ type: "storage_quota_exceeded" }]
        : [{ type: "retry_scheduled", attempt: 1, delayMs: 1000 }],
    );
    expect(await store.getCursor()).toBe(0);
    const [[pending]] = await store.readEntries(["all"]);
    expect(pending).toMatchObject({ dirty: true, baseRevision: 0 });
    await peer.close();
    const next = await wasm(server.baseUrl, remote, vault, store);
    expect((await next.device.runtime.syncOnce(undefined)).complete).toBe(true);
    expect(await store.getCursor()).toBe(1);
    expect(await store.readEntries(["all"])).toMatchObject([
      [{ entryId: pending.entryId, dirty: false, baseRevision: 1 }],
    ]);
    expect(await vault.readText("retry.md")).toBe("keep");
  },
);

it("leaves an unsupported create unrequested until the snapshot host supports it", async () => {
  const remote = await createVault(server.baseUrl, session.cookie);
  const sender = await wasm(server.baseUrl, remote);
  sender.vault.seedText("retry.md", "unchanged");
  expect((await sender.device.runtime.syncOnce(undefined)).complete).toBe(true);
  const { device, store, vault } = await wasm(server.baseUrl, remote);
  const events = vi.spyOn(device.diagnostics, "record");
  const http = vi.spyOn(device.network.httpClient, "request");
  vault.blockWrites.create = false;
  await expect(device.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
  expect(await store.getCursor()).toBe(0);
  expect(await store.readEntries(["all"])).toEqual([[]]);
  expect(await vault.exists("retry.md")).toBe(false);
  expect(http).not.toHaveBeenCalled();
  expect(events).toHaveBeenCalledWith({
    type: "installation_deferred",
    reason: "unsupported_write",
  });
  expect(
    events.mock.calls.some(
      ([e]) => e.type === "storage_quota_exceeded" || e.type === "retry_scheduled",
    ),
  ).toBe(false);
  vault.blockWrites.create = true;
  await device.runtime.pullOnlyOnce();
  expect(http).toHaveBeenCalled();
  expect(await vault.readText("retry.md")).toBe("unchanged");
  expect(await store.getCursor()).toBe(1);
});
