import { createHash } from "node:crypto";
import { createBytesInFlightBudget, SyncContentRuntime } from "@synch/sync-runtime/content";
import { createFixedBudget } from "@synch/sync-runtime/testing";
import { createVault, signUp } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { snapshotVault } from "../../../apps/obsidian-plugin/src/test-support/snapshot-vault";
import { VaultDevice } from "./device";
import { sample } from "./sample";

const MiB = 1024 ** 2;
const path = "sample.png";
const changes = ["growth", "truncation", "replacement"];
function newBytes(change: string) {
  return new Uint8Array(change === "growth" ? 7 : change === "truncation" ? 0 : 3).fill(1);
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function obsidianSnapshots(protocol: "v2" | "v3") {
  let server: TestServer;
  let cookie: string;
  beforeAll(async () => {
    server = await startServer("node");
    cookie = await signUp(server.baseUrl);
  });
  afterAll(async () => { await server?.close(); });

  describe.each(["desktop", "mobile"])(`Obsidian ${protocol} on %s`, platform => {
    const mobile = platform === "mobile";
    async function setup(bulk?: number | "legacy") {
      const remote = await createVault(server.baseUrl, cookie);
      const vault = snapshotVault(mobile);
      const protectedBytes = (mobile ? 8 : 24) * MiB;
      const budget = bulk === "legacy"
        ? createBytesInFlightBudget()
        : createFixedBudget(mobile, undefined, {}, bulk ? { bytes: protectedBytes + bulk } : {});
      const content = new SyncContentRuntime({ byteBudget: budget });
      const device = new VaultDevice(platform, server.baseUrl, remote, remote.key, vault.adapter, undefined, content);
      const { runtime, store } = device;
      runtime.enableAdmissionMetrics();
      onTestFinished(async () => {
        try {
          await device.close();
          await content.dispose();
          expect(vault.bypasses).toBe(0);
          expect(runtime.hasInFlightSyncWork()).toBe(false);
        } finally {
          budget.dispose();
          vault.restore();
        }
      });
      await device.initialize(remote);
      return { device, vault, runtime, store, content, budget, remote };
    }

    it("reads once per snapshot across discovery, upload and live verification", async () => {
      const { device, vault, runtime, store } = await setup();
      const bytes = sample();
      await vault.save(path, bytes);
      const gate = device.network.holdNextCommit();
      const sync = runtime.syncOnce(undefined);
      const upload = { api: "adapter", size: bytes.length };
      const expected = [{ api: "vault", size: bytes.length }, upload];
      try {
        await expect.poll(gate.hasReached, { timeout: 5000 }).toBe(true);
        // V3 plans both blocks from one buffer, then verifies the live file.
        if (protocol === "v3") expected.push(upload);
        expect(vault.reads).toEqual(expected);
      } finally {
        gate.release();
      }
      expect((await sync).complete).toBe(true);
      expect(device.errors).toEqual([]);
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toHaveLength(1);
      expect(rows[0].baseV3?.contentRef?.rootKind).toBe(protocol === "v3" ? "manifest" : undefined);
      expect(rows[0].baseHash).toBe(hash(bytes));
      if (protocol === "v3") expected.push(upload); // receipt verification
      expect(vault.reads).toEqual(expected);
      expect(runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
      expect(runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBe(0);
    });

    it("admits the exact bulk limit, skips one byte over and still syncs a note", async () => {
      // V2 holds plaintext plus three envelopes. V3 holds scratch, two
      // snapshots and four framed copies for an input below the block cap.
      const bulk = protocol === "v2" ? MiB + 3 * (MiB + 33) : 4 * MiB + 6 * MiB;
      const { device, runtime, store, vault, budget } = await setup(bulk);
      await vault.save("large.png", new Uint8Array(MiB + 1));
      await vault.save(path, new Uint8Array(MiB));
      await vault.save("note.md", new Uint8Array([65]));
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      expect(device.errors).toEqual([]);
      expect(vault.reads.some(read => read.size === MiB + 1)).toBe(false);
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toHaveLength(2);
      expect(rows.map(row => row.localPath)).toEqual(expect.arrayContaining(["note.md", path]));
      expect(rows.every(row => !row.dirty)).toBe(true);
      expect(await vault.adapter.exists("large.png")).toBe(true);
      const metrics = runtime.admissionMetrics()!;
      expect(metrics.peakChargedBytes).toBeGreaterThanOrEqual(bulk);
      expect(metrics.peakChargedBytes).toBeLessThanOrEqual(budget.limit!);
      expect(metrics.peakLegacyOverageBytes).toBe(0);
      expect(metrics.peakExclusiveOverageBytes).toBe(0);
    });

    it("leaves an already pending attachment deferred if it outgrows the budget", async () => {
      const { runtime, vault, store, device } = await setup(10 * MiB);
      await vault.save(path, new Uint8Array(3));
      await runtime.reconcileOnce();
      vault.reads.length = 0;
      await vault.save(path, new Uint8Array(3 * MiB));
      await vault.save("note.md", Uint8Array.of(65));
      await runtime.syncOnce(undefined);
      expect(device.errors).toEqual([]);
      expect(vault.reads.every(read => read.size === 1)).toBe(true);
      const [rows] = await store.readEntries(["all"]);
      expect(rows.find(row => row.localPath === "note.md")).toMatchObject({ baseRevision: 1, dirty: false });
      expect(rows.find(row => row.localPath === path)).toMatchObject({ dirty: true, pendingBaseRevision: 0 });
      expect(await vault.adapter.getFileSize(path)).toBe(3 * MiB);
    });

    it("defers a snapshot backed by a larger allocation without blocking another note", async () => {
      const { runtime, vault, store, device } = await setup();
      await vault.save(path, Uint8Array.of(1, 2, 3));
      await runtime.reconcileOnce();
      const read = vault.adapter.readBytes.bind(vault.adapter);
      vault.adapter.readBytes = async name => {
        const bytes = await read(name);
        if (name !== path) return bytes;
        const backing = new Uint8Array(bytes.length + 1);
        backing.set(bytes);
        return backing.subarray(0, bytes.length);
      };
      await vault.save("note.md", Uint8Array.of(65));
      await runtime.syncOnce(undefined);
      expect(device.errors).toEqual([]);
      const [rows] = await store.readEntries(["all"]);
      expect(rows.find(row => row.localPath === "note.md")).toMatchObject({ baseRevision: 1, dirty: false });
      expect(rows.find(row => row.localPath === path)).toMatchObject({ dirty: true, pendingBaseRevision: 0 });
      vault.adapter.readBytes = read;
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      expect(await store.listDirtyEntries(10)).toEqual([]);
    });

    it.each([...changes, "removal"])("rechecks %s while waiting for bytes", async change => {
      const { device, runtime, store, vault, content, budget } = await setup();
      await vault.save(path, new Uint8Array(3));
      const stat = await vault.adapter.statFile(path);
      const finish = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const busy = content.hashFile(budget.limit!, async () => {
        started.resolve();
        await finish.promise;
        return new Uint8Array(1);
      });
      await Promise.race([started.promise, busy]);
      const edit = device.change({ operation: "modify", path, file: {
        stat, currentStat: () => vault.adapter.statFile(path), readBytes: () => vault.adapter.readBytes(path),
      } });
      const changed = newBytes(change);
      try {
        await expect.poll(() => runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(0);
        expect(vault.reads).toEqual([]);
        if (change === "removal") await vault.remove(path);
        else await vault.save(path, changed, change === "replacement");
      } finally {
        finish.resolve();
        await busy;
      }
      if (change === "removal") {
        await expect(edit).rejects.toThrow(/cannot stat/i);
        expect(vault.reads).toEqual([]);
        expect(await store.listDirtyEntries(10)).toEqual([]);
        return;
      }
      await edit;
      expect(vault.reads).toEqual([{ api: "adapter", size: changed.length }]);
      const [rows] = await store.readEntries(["all"]);
      expect(rows[0].pendingHash).toBe(hash(changed));
    });

    it.each(changes)("rejects %s during a read and rescans the new file", async change => {
      const { runtime, vault, store } = await setup();
      await vault.save(path, new Uint8Array(3));
      const changed = newBytes(change);
      vault.duringNextRead(() => vault.save(path, changed, change === "replacement"));
      await runtime.reconcileOnce();
      expect(vault.reads.map(read => read.size)).toEqual([3, changed.length]);
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toMatchObject([{ pendingHash: hash(changed), dirty: true }]);
    });

    it("does not infer a deletion if the file disappears during a scan", async () => {
      const { runtime, vault, store } = await setup();
      await vault.save(path, new Uint8Array(3));
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      await vault.save(path, new Uint8Array(4));
      vault.duringNextRead(() => vault.remove(path));
      await expect(runtime.reconcileOnce()).rejects.toThrow(/cannot stat/i);
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toMatchObject([{ dirty: false, baseRevision: 1, baseDeleted: false }]);
      expect(await store.listDirtyEntries(10)).toEqual([]);
    });

    it("never publishes bytes replaced during the upload read", async () => {
      const { runtime, vault, store, device } = await setup();
      await vault.save(path, new Uint8Array(3));
      await runtime.reconcileOnce();
      const changed = Uint8Array.of(1, 2, 3);
      vault.duringNextRead(() => vault.save(path, changed, true));
      const first = await runtime.syncOnce(undefined);
      expect(vault.reads[1].api).toBe("adapter");
      if (!first.complete) {
        expect(device.network.uploads).toEqual([]);
        expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 0 });
        await runtime.reconcileOnce();
        expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      }
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toMatchObject([{ baseRevision: 1, baseHash: hash(changed), dirty: false }]);
      expect(await vault.adapter.readBytes(path)).toEqual(changed);
    });

    if (protocol === "v2") {
      it("uses the Obsidian snapshot reader on the release budget too", async () => {
        const { vault, runtime, store } = await setup("legacy");
        const bytes = Uint8Array.of(65, 66);
        await vault.save(path, bytes);
        expect((await runtime.syncOnce(undefined)).complete).toBe(true);
        expect(vault.reads).toEqual([{ api: "vault", size: 2 }, { api: "adapter", size: 2 }]);
        const [rows] = await store.readEntries(["all"]);
        expect(rows).toMatchObject([{ baseRevision: 1, baseHash: hash(bytes), dirty: false }]);
      });
    } else {
      it("installs a large v2 envelope through the Obsidian adapter and checks the live file", async () => {
        const { seedLegacy } = await import("../fixed/legacy");
        const { remote, runtime, vault, store, budget } = await setup(4 * MiB);
        const bytes = new Uint8Array(10 * MiB).fill(74);
        await seedLegacy(server.baseUrl, remote, { [path]: bytes });
        expect((await runtime.syncOnce(undefined)).complete).toBe(true);
        expect(await store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
        expect(vault.reads).toContainEqual({ api: "adapter", size: bytes.length });
        expect(hash(await vault.adapter.readBytes(path))).toBe(hash(bytes));
        const metrics = runtime.admissionMetrics()!;
        expect(metrics.peakExclusiveOverageBytes).toBeGreaterThan(0);
        expect(metrics.peakChargedBytes).toBe(budget.limit! + metrics.peakExclusiveOverageBytes);
        expect(metrics.peakLegacyOverageBytes).toBe(0);
      });

      it("observes a same-length save while the commit is in flight", async () => {
        const { device, runtime, store, vault } = await setup();
        await vault.save(path, Uint8Array.of(1, 2, 3));
        const gate = device.network.holdNextCommit();
        const sync = runtime.syncOnce(undefined);
        const replacement = Uint8Array.of(3, 2, 1);
        try {
          await expect.poll(gate.hasReached, { timeout: 5000 }).toBe(true);
          await vault.save(path, replacement, true);
        } finally {
          gate.release();
        }
        await sync;
        expect(device.errors).toEqual([]);
        const [rows] = await store.readEntries(["all"]);
        expect(rows[0].pendingHash ?? rows[0].baseHash).toBe(hash(replacement));
        expect(await vault.adapter.readBytes(path)).toEqual(replacement);
      });
    }

    it("holds the grant until a cancelled read settles and discards the late result", async () => {
      const { runtime, store, vault, budget, content } = await setup();
      await vault.save(path, new Uint8Array(3));
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      vault.duringNextRead(() => {
        started.resolve();
        return finish.promise;
      });
      const scan = runtime.reconcileOnce();
      let reads = 0;
      let waiting: Promise<unknown> | undefined;
      try {
        await Promise.race([started.promise, scan]);
        runtime.stopAutoSync();
        await expect(scan).rejects.toThrow(/cancelled/i);
        const waits = runtime.admissionMetrics()!.admissionWaits;
        waiting = content.hashFile(budget.limit!, async () => {
          reads++;
          return new Uint8Array(1);
        });
        await expect.poll(() => runtime.admissionMetrics()?.admissionWaits).toBeGreaterThan(waits);
        expect(reads).toBe(0);
      } finally {
        finish.resolve();
        await waiting;
      }
      expect(reads).toBe(1);
      expect(await store.listDirtyEntries(10)).toEqual([]);
      expect(await vault.adapter.exists(path)).toBe(true);
    });
  });
}
