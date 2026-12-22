import { applyReconcileEntryUpdates } from "@synch/sync-runtime/testing";
import { createHash } from "node:crypto";
import { signUp } from "@synch/sync-testkit/account";
import { startServer, startUpgradeServer, type TestServer } from "@synch/sync-testkit/server";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { snapshotSetup } from "./snapshot";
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
    server = protocol === "v2" ? await startUpgradeServer() : await startServer("self-host");
    cookie = await signUp(server.baseUrl);
  });
  afterAll(async () => { await server?.close(); });

  describe.each(["desktop", "mobile"])(`Obsidian ${protocol} on %s`, platform => {
    const mobile = platform === "mobile";
    const setup = snapshotSetup(platform, () => ({ baseUrl: server.baseUrl, cookie }));

    const settings = ".obsidian/app.json";
    const encode = (value: string) => new TextEncoder().encode(value);
    // Adaptive can prepare the whole small batch while earlier commits or
    // installs wait. Its HTTP target limits concurrent requests, not total requests.
    it.runIf(protocol === "v3")("syncs independent notes while the first commit and copy are waiting", async () => {
      const sender = await setup();
      const width = mobile ? 8 : 12;
      const notes = Array.from({ length: width }, (_, i) => `note-${i}.md`);
      for (const name of notes) await sender.vault.save(name, encode(name));
      const push = await sender.device.network.controls.during("commit", () => sender.runtime.syncOnce(undefined), async () => {
        await expect.poll(() => sender.device.network.uploads.length, { timeout: 5000 }).toBe(width);
        expect(await sender.store.getCursor()).toBe(0);
      });
      expect(push.complete, String(sender.device.errors)).toBe(true);
      expect(await sender.store.getCursor()).toBe(notes.length);
      expect(await sender.store.listDirtyEntries()).toEqual([]);

      const peer = await setup(undefined, { remote: sender.remote });
      const copy = Promise.withResolvers<void>();
      let copyStarted = false;
      peer.vault.duringNextRead(() => {
        copyStarted = true;
        return copy.promise;
      });
      const pull = peer.runtime.pullOnlyOnce();
      try {
        await expect.poll(() => copyStarted, { timeout: 5000 }).toBe(true);
        await expect.poll(() => peer.device.network.downloads.length, { timeout: 5000 }).toBe(width);
        expect(await peer.store.getCursor()).toBe(0);
      } finally {
        copy.resolve();
      }
      await pull;
      expect(await peer.store.getCursor()).toBe(notes.length);
      for (const name of notes) expect(await peer.vault.adapter.readBytes(name)).toEqual(encode(name));
      expect(peer.device.errors).toEqual([]);
    });

    it.runIf(protocol === "v3")("finishes active uploads after a sibling fails and retries only pending notes", async () => {
      const sender = await setup();
      // This test injects a per-file PUT failure on a server without SBT2.
      sender.device.network.blockPutBatch = false;
      const width = mobile ? 2 : 4;
      for (let i = 0; i <= width; i++) await sender.vault.save(`note-${i}.md`, encode(String(i)));
      const { controls } = sender.device.network;
      const push = await controls.during("upload",
        () => controls.failUpload("unavailable", () => sender.runtime.syncOnce(undefined), 1),
        async () => { await expect.poll(() => controls.uploadAttempts, { timeout: 5000 }).toBeGreaterThanOrEqual(width); },
      );
      expect(push.complete).toBe(false);
      expect(await sender.store.getCursor()).toBe(0);
      // One PUT failed. Any notes that had not started must also remain dirty.
      expect(controls.uploadAttempts).toBeLessThanOrEqual(width + 1);
      expect(await sender.store.listDirtyEntries()).toHaveLength(width + 2 - controls.uploadAttempts);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      expect(await sender.store.getCursor()).toBe(width + 1);
      expect(await sender.store.listDirtyEntries()).toEqual([]);
      expect(controls.uploadAttempts).toBe(width + 2);
    });

    it.runIf(protocol === "v3")("waits for an active vault copy when a sibling install fails", async () => {
      const sender = await setup();
      const width = mobile ? 2 : 4;
      const notes = Array.from({ length: width + 1 }, (_, i) => `note-${i}.md`);
      for (const name of notes) await sender.vault.save(name, encode(name));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);

      const peer = await setup(undefined, { remote: sender.remote });
      const { adapter } = peer.vault;
      const create = adapter.writeBytesIfAbsent.bind(adapter);
      const gate = Promise.withResolvers<void>();
      let started = false;
      let copied = false;
      let failed = false;
      adapter.writeBytesIfAbsent = async (name, bytes, operation) => {
        if (!started) {
          started = true;
          await gate.promise;
          copied = await create(name, bytes, operation);
          return copied;
        }
        if (!failed) {
          failed = true;
          throw new Error("sibling install failed");
        }
        return create(name, bytes, operation);
      };
      const pull = peer.runtime.pullOnlyOnce().catch((error: Error) => ({ error, copied }));
      try {
        await expect.poll(() => failed, { timeout: 5000 }).toBe(true);
      } finally {
        gate.resolve();
      }
      expect(await pull).toMatchObject({ error: { message: "sibling install failed" }, copied: true });
      expect(peer.device.network.downloads).toHaveLength(notes.length);
      expect(await peer.store.getCursor()).toBe(0);
      adapter.writeBytesIfAbsent = create;
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(notes.length);
      for (const name of notes) expect(await adapter.readBytes(name)).toEqual(encode(name));
    });

    const enabled = { enabled: true, mainSettings: true };
    async function settingsPair() {
      const sender = await setup();
      sender.device.updateConfigRules(enabled);
      await sender.vault.adapter.mkdir(".obsidian");
      await sender.vault.save(settings, encode('{"id":1}'));
      await sender.vault.save(".obsidian/workspace.json", encode("private"));
      await sender.vault.save(".obsidian/plugins/synch/data.json", encode("private"));
      expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
      expect(await sender.store.getCursor()).toBe(1);
      const peer = await setup(undefined, { remote: sender.remote });
      return { sender, peer };
    }

    it.runIf(protocol === "v3")("syncs managed settings, replaces them conditionally and applies a deletion", async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await peer.vault.adapter.exists(".obsidian/workspace.json")).toBe(false);
      await sender.vault.save(settings, encode('{"id":22}'));
      expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":22}'));
      await sender.vault.remove(settings);
      expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.getCursor()).toBe(3);
    });

    it.runIf(protocol === "v3")("replaces existing attachments across the manifest boundary", async () => {
      const sender = await setup();
      const peer = await setup(undefined, { remote: sender.remote });
      for (const size of [3, 5, 9 * MiB, 4]) {
        const bytes = new Uint8Array(size).fill(255);
        await sender.vault.save(path, bytes);
        expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
        await peer.runtime.pullOnlyOnce();
        const received = await peer.vault.adapter.readBytes(path);
        expect(hash(received)).toBe(hash(bytes));
        // Simulate Obsidian indexing the downloaded file before the next scan.
        await peer.vault.save(path, received);
        expect((await peer.runtime.reconcileOnce()).filesQueuedForUpsert).toBe(0);
        expect(await peer.vault.adapter.interruptedWriteSize()).toBeNull();
      }
    });

    it.runIf(protocol === "v3")("replaces binary theme assets in managed settings across the manifest boundary", async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      const asset = ".obsidian/themes/Example/image.bin";
      await sender.vault.adapter.mkdir(".obsidian/themes");
      await sender.vault.adapter.mkdir(".obsidian/themes/Example");
      for (const length of [3, 9 * MiB, 4]) {
        const bytes = new Uint8Array(length).fill(255);
        await sender.vault.save(asset, bytes);
        expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
        await peer.runtime.pullOnlyOnce();
        const received = await peer.vault.adapter.readBytes(asset);
        expect(received.length).toBe(length);
        expect(received.every(byte => byte === 255)).toBe(true);
        expect(await peer.vault.adapter.interruptedWriteSize()).toBeNull();
      }
    });

    it.runIf(protocol === "v3")("stops publication of managed settings while checking the private copy", async () => {
      const { peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      let disabled = false;
      peer.vault.duringNextRead(async () => {
        peer.device.updateConfigRules({ mainSettings: false });
        disabled = true;
      });
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow();
      expect(disabled).toBe(true);
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.getCursor()).toBe(0);
    });

    it.runIf(protocol === "v3")("applies a managed settings deletion over a queued edit", async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      await peer.vault.save(settings, encode("local edit"));
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toHaveLength(1);
      await sender.vault.remove(settings);
      await sender.runtime.syncOnce(undefined);
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(2);
    });

    it.runIf(protocol === "v3")("restores managed settings when a category is enabled at the current cursor", async () => {
      const { peer } = await settingsPair();
      peer.device.updateConfigRules({ enabled: true, mainSettings: false });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(1);
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.deferredFiles.list()).toMatchObject([{ path: settings }]);
      await peer.vault.adapter.mkdir(".obsidian");
      await peer.vault.save(settings, encode("device defaults"));
      peer.device.updateConfigRules(enabled);
      await peer.runtime.reconcileAfterFileRuleChange();
      expect(peer.device.errors).toEqual([]);
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(1);
      expect(peer.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("adopts managed settings over an unsent first-scan draft", async () => {
      const { peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.vault.adapter.mkdir(".obsidian");
      await peer.vault.save(settings, encode("device defaults"));
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await peer.store.getCursor()).toBe(1);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(peer.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("automatically recovers managed settings after a canceled deletion and restart", async () => {
      const { peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      await peer.vault.remove(settings);
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toMatchObject([{ op: "delete" }]);
      peer.device.updateConfigRules({ mainSettings: false });
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      await peer.close();
      const resumed = await setup(undefined, peer);
      resumed.device.updateConfigRules(enabled);
      expect((await resumed.runtime.syncOnce(undefined)).complete, String(resumed.device.errors)).toBe(true);
      expect(await resumed.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await resumed.store.getCursor()).toBe(1);
      expect(resumed.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("accepts a remote deletion of managed settings after canceling the local delete", async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      await peer.vault.remove(settings);
      await peer.runtime.reconcileOnce();
      peer.device.updateConfigRules({ mainSettings: false });
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      await sender.vault.remove(settings);
      await sender.runtime.syncOnce(undefined);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.deferredFiles.list()).toHaveLength(1);
      peer.device.updateConfigRules(enabled);
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(peer.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("retries managed settings after publishing a v2 file without a metadata hash", async () => {
      const { seedLegacy } = await import("./legacy");
      const peer = await setup();
      peer.device.updateConfigRules(enabled);
      await seedLegacy(server.baseUrl, peer.remote, { [settings]: encode("first") });
      await peer.runtime.pullOnlyOnce();
      const first = await peer.store.getEntryByPath(settings);
      if (!first) throw new Error("Missing legacy settings");
      const bytes = encode("legacy");
      await seedLegacy(server.baseUrl, peer.remote, { [settings]: bytes }, undefined, {
        replace: { entryId: first.entryId, revision: 1 }, omitHash: true,
      });
      const transact = peer.store.transactEntries.bind(peer.store);
      let failed = false;
      peer.store.transactEntries = async (reads, decide) => {
        if (!failed && reads.op === "commitPush") {
          failed = true;
          throw new Error("Interrupted entry commit");
        }
        return transact(reads, decide);
      };
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow();
      expect(failed).toBe(true);
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(bytes);
      expect(await peer.store.getCursor()).toBe(1);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(peer.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("filters private v2 paths and restores only allowed managed settings", async () => {
      const { seedLegacy } = await import("./legacy");
      const peer = await setup();
      const privatePaths = [".obsidian/workspace.json", ".obsidian/workspace-mobile.json", ".obsidian/plugins/synch/data.json", ".obsidian/plugins/Synch/main.js"];
      await seedLegacy(server.baseUrl, peer.remote, {
        ...Object.fromEntries(privatePaths.map(path => [path, encode("private")])),
        [settings]: encode("previous"),
      });
      peer.device.updateConfigRules({ ...enabled, communityPluginFiles: true, communityPluginData: true });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode("previous"));
      for (const path of privatePaths) expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(5);
    });

    it.runIf(protocol === "v3").each(["edit", "disable"])("protects managed settings during download on %s", async action => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      await sender.vault.save(settings, encode('{"id":2}'));
      await sender.runtime.syncOnce(undefined);
      await peer.device.network.controls.during("download",
        async () => { await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow(); },
        async () => {
          if (action === "disable") peer.device.updateConfigRules({ mainSettings: false });
          else await peer.vault.save(settings, encode('{"id":3}'));
        },
      );
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode(action === "edit" ? '{"id":3}' : '{"id":1}'));
      expect(await peer.store.getCursor()).toBe(1);
    });

    it.runIf(protocol === "v3")("applies an authenticated v2 deletion and leaves a new path owner alone", async () => {
      const { seedLegacy } = await import("./legacy");
      const peer = await setup();
      const bytes = new TextEncoder().encode("original");
      await seedLegacy(server.baseUrl, peer.remote, { [path]: bytes }, {
        path,
        async beforeDelete() {
          await peer.runtime.pullOnlyOnce();
          expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
          expect(await peer.store.getCursor()).toBe(1);
        },
      });
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.store.getCursor()).toBe(2);
      const [rows] = await peer.store.readEntries(["all"]);
      expect(rows).toMatchObject([{ baseDeleted: true, baseRevision: 2, baseBlobId: null, baseV3: { contentRef: null } }]);

      // A fresh replica sees only the tombstone. Even identical bytes at
      // the same path do not establish that this device installed the file.
      const fresh = await setup(undefined, { remote: peer.remote });
      await fresh.vault.save(path, bytes);
      await fresh.runtime.pullOnlyOnce();
      expect(await fresh.vault.adapter.readBytes(path)).toEqual(bytes);
      expect(await fresh.store.readEntries(["all"])).toEqual([[]]);
      expect(await fresh.store.getCursor()).toBe(2);
    });

    it.runIf(protocol === "v3").each(["v2", "v3"])("replays a deletion excluded by %s before a new ID reuses the original path", async version => {
      const { seedLegacy } = await import("./legacy");
      const peer = await setup();
      const bytes = new TextEncoder().encode("original");
      const finalPath = "Archive/deleted.png";
      await seedLegacy(server.baseUrl, peer.remote, { [path]: bytes }, {
        path, finalPath,
        async beforeDelete(entryId, blobId) {
          await peer.vault.save(path, bytes);
          await peer.store.upsertEntry({
            entryId, path, revision: 1, blobId, hash: hash(bytes), deleted: false, updatedAt: 1, localSize: bytes.length,
          });
          await peer.store.setCursor(1);
          if (version === "v2") {
            // V2 released the remote path when saving a deferred move.
            await peer.store.deferredFiles.put([{ entryId, path: finalPath, revision: 2 }]);
            await peer.store.setCursor(2);
          }
        },
      });
      peer.device.updateFileRules({ excludedFolders: ["Archive"] });
      if (version === "v3") await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.store.deferredFiles.list()).toMatchObject([{ path: finalPath, revision: 2 }]);

      const replacement = new TextEncoder().encode("replacement");
      await seedLegacy(server.baseUrl, peer.remote, { [path]: replacement });
      peer.device.updateFileRules({ excludedFolders: [] });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(await peer.vault.adapter.readBytes(path)).toEqual(replacement);
      expect(await peer.store.getCursor()).toBe(3);
    });

    it.runIf(protocol === "v3").each([
      ["note.md", "conflict-copy"], ["note.md", "prefer-remote"],
      ["photo.png", "conflict-copy"], ["photo.png", "prefer-remote"],
    ] as const)("resolves simultaneous edits to %s with %s", async (name, policy) => {
      const bytes = (value: number) => name.endsWith(".md")
        ? encode(`first\nline ${value}\nlast\n`) : Uint8Array.of(255, 0, value);
      const sender = await setup();
      await sender.vault.save(name, bytes(1));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      let peer = await setup(undefined, { remote: sender.remote });
      await peer.runtime.pullOnlyOnce();
      await peer.vault.save(name, bytes(2));
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toHaveLength(1);
      await sender.vault.save(name, bytes(3));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      // The policy can change after the editor queued the local version.
      peer.device.conflictPolicy = policy;
      if (name.endsWith(".png")) {
        // Lose the receipt after a real capture and restart before the
        // entry commit. A published copy must survive a policy change.
        const files = peer.vault.adapter;
        const move = files.moveVerifiedFile.bind(files);
        let captured = false;
        files.moveVerifiedFile = async (...args) => {
          if (!await move(...args)) return false;
          captured = true;
          throw new Error("Interrupted after capture");
        };
        await peer.close();
        peer = await setup(undefined, peer);
        peer.device.conflictPolicy = policy;
        await peer.runtime.syncOnce(undefined);
        expect(captured).toBe(true);
        expect(await files.exists(name)).toBe(false);
        expect(await peer.store.getCursor()).toBe(1);
        expect(peer.device.network.uploads).toHaveLength(0);
        files.moveVerifiedFile = move;
        await peer.close();
        peer = await setup(undefined, peer);
        peer.device.conflictPolicy = "prefer-remote";
      }
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(peer.device.errors).toEqual([]);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      const copy = policy === "conflict-copy";
      expect(peer.device.network.uploads).toHaveLength(copy ? 1 : 0);
      const fresh = await setup(undefined, { remote: peer.remote });
      await fresh.runtime.pullOnlyOnce();
      for (const replica of [peer, fresh]) {
        const [rows] = await replica.store.readEntries(["all"]);
        expect(rows).toHaveLength(copy ? 2 : 1);
        expect(await replica.vault.adapter.readBytes(name)).toEqual(bytes(3));
        if (copy) {
          const saved = rows.find(r => r.localPath !== name)?.localPath;
          if (!saved) throw new Error("Missing conflict copy");
          expect(saved).toContain(" (conflict ");
          expect(await replica.vault.adapter.readBytes(saved)).toEqual(bytes(2));
        }
      }
    });

    it.runIf(protocol === "v3").each(["replace", "manifest", "rename", "delete", "scheduled replacement"])(
      "rescans a watcher-late save before %s without losing its original base", async operation => {
        const source = "edit.md";
        const to = "moved.md";
        const original = encode("initial");
        const saved = encode(operation === "rename" ? "a longer save" : "edited!");
        const sender = await setup();
        await sender.vault.save(source, original);
        expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
        const peer = await setup(undefined, { remote: sender.remote });
        await peer.runtime.pullOnlyOnce();
        await peer.vault.save(source, original);
        await peer.runtime.reconcileOnce();
        const [[base]] = await peer.store.readEntries(["all"]);
        if (operation === "rename") {
          const adapter = sender.vault.adapter;
          await sender.vault.save(to, original);
          await sender.vault.remove(source);
          await sender.device.change({
            operation: "rename", oldPath: source, path: to, fromIncluded: true,
            file: { stat: await adapter.statFile(to), currentStat: () => adapter.statFile(to), readBytes: () => adapter.readBytes(to) },
          });
        } else if (operation === "delete") {
          await sender.vault.remove(source);
        } else {
          await sender.vault.save(source, operation === "manifest" ? new Uint8Array(9 * MiB).fill(65) : encode("remote"));
        }
        expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
        const files = peer.vault.adapter;
        // Bypass the watcher and leave the indexed timestamp unchanged.
        let edited = false;
        const save = async () => {
          edited = true;
          if (saved.length === original.length) await files.writeBinary(source, saved);
          else await peer.vault.save(source, saved);
        };
        if (operation === "rename" || operation === "delete") {
          peer.vault.duringNextMove(save);
        } else {
          const replace = files.writeTextIfUnchanged.bind(files);
          files.writeTextIfUnchanged = async (...args) => { await save(); return replace(...args); };
        }
        if (operation === "scheduled replacement") {
          // A follow-up pull can resolve the conflict in this same sync.
          // Only the independent copy should reach the upload queue.
          expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
          expect(edited).toBe(true);
          expect(peer.device.errors).toEqual([]);
          expect(peer.device.network.uploads).toHaveLength(1);
          expect(await peer.store.deferredFiles.list()).toEqual([]);
          expect(await peer.store.listDirtyEntries()).toEqual([]);
          const [rows] = await peer.store.readEntries(["all"]);
          expect(rows).toHaveLength(2);
          expect(rows.find(r => r.entryId === base.entryId)).toMatchObject({ localPath: source, baseRevision: 2 });
          const copy = rows.find(r => r.entryId !== base.entryId);
          expect(copy).toMatchObject({ localHash: hash(saved), baseRevision: 1 });
          const copyPath = copy?.localPath;
          if (!copyPath) throw new Error("Missing conflict copy");
          expect(copyPath).toMatch(/^edit \(conflict .+\)\.md$/);
          const fresh = await setup(undefined, { remote: peer.remote });
          await fresh.runtime.pullOnlyOnce();
          for (const adapter of [files, fresh.vault.adapter]) {
            expect(await adapter.readBytes(source)).toEqual(encode("remote"));
            expect(await adapter.readBytes(copyPath)).toEqual(saved);
          }
          return;
        }
        await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
        expect(await peer.store.listDirtyEntries()).toEqual([]);
        expect(edited).toBe(true);
        expect(await files.readBytes(source)).toEqual(saved);
        expect(await files.exists(to)).toBe(false);
        expect(await peer.store.getCursor()).toBe(1);
        await peer.close();
        const resumed = await setup(undefined, peer);
        await resumed.runtime.reconcileOnce();
        const [rows] = await resumed.store.readEntries(["all"]);
        expect(rows).toMatchObject([{
          entryId: base.entryId, localPath: source, localHash: hash(saved), pendingOp: "upsert",
          pendingBaseHash: hash(original), pendingBaseRevision: 1, pendingBaseV3: base.baseV3,
        }]);
        expect(resumed.device.network.uploads).toHaveLength(0);
      },
    );

    type Replica = Awaited<ReturnType<typeof setup>>;
    async function moveNote(replica: Replica, from: string, to: string, bytes: Uint8Array) {
      const adapter = replica.vault.adapter;
      await replica.vault.save(to, bytes);
      await replica.vault.remove(from);
      await replica.device.change({
        operation: "rename", oldPath: from, path: to, fromIncluded: true,
        file: { stat: await adapter.statFile(to), currentStat: () => adapter.statFile(to), readBytes: () => adapter.readBytes(to) },
      });
    }

    it.runIf(mobile && protocol === "v3")("resumes a declined install on mobile storage that overwrites occupied copies", async () => {
      const sender = await setup();
      const note = "note.md";
      const original = encode("initial");
      const updated = encode("remote");
      await sender.vault.save(note, original);
      await sender.vault.save(path, original);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);

      const peer = await setup(undefined, { remote: sender.remote });
      const files = peer.vault.adapter;
      const storage = peer.vault.plugin.app.vault.adapter;
      storage.copy = async (from, to) => {
        if (!to.startsWith(".synch/replacements-v1/probes/")) throw new Error("Unsafe copy");
        await storage.writeBinary(to, await storage.readBinary(from));
      };
      // Storage acknowledges the file writes but loses them before readback.
      const write = storage.writeBinary.bind(storage);
      let dropped = false;
      storage.writeBinary = async (name, bytes, options) => {
        if (name !== note && name !== path) return write(name, bytes, options);
        dropped = true;
      };
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(dropped).toBe(true);
      expect(await files.exists(note)).toBe(false);
      expect(await files.exists(path)).toBe(false);
      expect(await peer.store.getCursor()).toBe(0);
      storage.writeBinary = write;
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(await sender.store.getCursor());
      expect(await files.readBytes(note)).toEqual(original);
      expect(await files.readBytes(path)).toEqual(original);
      await peer.vault.refreshIndex([note, path]);

      await sender.vault.save(note, updated);
      await sender.vault.save(path, updated);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await files.readBytes(note)).toEqual(updated);
      expect(await files.readBytes(path)).toEqual(updated);
      await peer.vault.refreshIndex([note, path]);

      await moveNote(sender, note, "moved.md", updated);
      await sender.vault.remove(path);
      await sender.device.change({ operation: "delete", path });
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await files.exists(note)).toBe(false);
      expect(await files.exists(path)).toBe(false);
      expect(await files.readBytes("moved.md")).toEqual(updated);
      expect(await peer.store.getCursor()).toBe(await sender.store.getCursor());
    });

    it.runIf(protocol === "v3").each([
      ["rename", "edit", "new"], ["edit", "rename", "new"],
      ["rename", "other", "new"], ["other", "rename", "new"],
      ["rename", "delete", "new"], ["delete", "rename", "new"],
      ["rename and edit", "edit", "retained"], ["edit", "rename and edit", "retained"],
      ["rename and edit", "edit", "new"], ["edit", "rename and edit", "new"],
    ])("reconciles competing moves with %s arriving before %s on a %s base", async (first, second, history) => {
      const from = "original.md";
      const to = "folder/moved.md";
      const other = "other.md";
      const base = encode("first\nmiddle\nlast\n");
      const edited = encode("first\nmiddle\nedited\n");
      const movedEdit = encode("changed\nmiddle\nlast\n");
      const both = first === "rename and edit" || second === "rename and edit";
      const a = await setup();
      if (history === "retained") {
        // Conversion retains the exact common base for a three-way merge.
        const { seedLegacy } = await import("./legacy");
        await seedLegacy(server.baseUrl, a.remote, { [from]: base });
        await a.runtime.pullOnlyOnce();
        await a.vault.save(from, base);
        await a.runtime.reconcileOnce();
      } else {
        await a.vault.save(from, base);
        expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      }
      const b = await setup(undefined, { remote: a.remote });
      await b.runtime.pullOnlyOnce();
      await b.vault.save(from, base);
      await b.runtime.reconcileOnce();
      const [[initial]] = await b.store.readEntries(["all"]);
      const change = async (replica: Replica, op: string) => {
        if (op === "delete") await replica.vault.remove(from);
        else if (op === "edit") await replica.vault.save(from, edited);
        else {
          await moveNote(replica, from, op === "other" ? other : to, base);
          if (op === "rename and edit") await replica.vault.save(to, movedEdit);
        }
        await replica.runtime.reconcileOnce();
        expect(await replica.store.listDirtyEntries()).toHaveLength(1);
      };
      await change(a, first);
      await change(b, second);
      for (const replica of [a, b]) {
        const result = await replica.runtime.syncOnce(undefined);
        expect(result.complete, String(replica.device.errors)).toBe(true);
        expect(replica.device.errors).toEqual([]);
        expect(await replica.store.listDirtyEntries()).toEqual([]);
      }
      await a.runtime.pullOnlyOnce();
      const changed = first === "edit" || second === "edit";
      const expected = both ? encode("changed\nmiddle\nedited\n") : changed ? edited : base;
      const deleted = first === "delete";
      const winner = first === "other" ? other : to;
      const fresh = await setup(undefined, { remote: a.remote });
      await fresh.runtime.pullOnlyOnce();
      if (both && history === "new") {
        // A brand new v3 file has no retained first revision. Keep both edits.
        const remoteName = first === "edit" ? from : to;
        for (const replica of [a, b, fresh]) {
          const [rows] = await replica.store.readEntries(["all"]);
          expect(rows).toHaveLength(2);
          expect(rows.find(r => r.entryId === initial.entryId)).toMatchObject({ localPath: remoteName, baseRevision: 2 });
          const copy = rows.find(r => r.entryId !== initial.entryId)?.localPath;
          expect(copy).toContain(" (conflict ");
          if (!copy) throw new Error("Missing conflict copy");
          expect(await replica.vault.adapter.readBytes(copy)).toEqual(first === "edit" ? movedEdit : edited);
          expect(await replica.vault.adapter.readBytes(remoteName)).toEqual(first === "edit" ? edited : movedEdit);
          expect(await replica.vault.adapter.exists(first === "edit" ? to : from)).toBe(false);
          expect(await replica.store.deferredFiles.list()).toEqual([]);
        }
        expect(a.device.network.uploads.length + b.device.network.uploads.length).toBe(3);
        return;
      }
      for (const replica of [a, b]) {
        const [rows] = await replica.store.readEntries(["all"]);
        const entry = rows.find(r => r.entryId === initial.entryId);
        expect(entry).toMatchObject({ baseRevision: changed ? 3 : 2, baseDeleted: deleted });
        expect(rows).toHaveLength(deleted ? 2 : 1);
        expect(await replica.store.deferredFiles.list()).toEqual([]);
      }
      const [visible] = await fresh.store.readEntries(["all"]);
      expect(visible).toHaveLength(1);
      const name = visible[0].localPath;
      if (!name) throw new Error("Missing live file");
      if (deleted) {
        expect(name).toContain(" (conflict ");
        expect(visible[0].entryId).not.toBe(initial.entryId);
      } else {
        expect(name).toBe(winner);
        expect(visible[0].entryId).toBe(initial.entryId);
      }
      for (const replica of [a, b, fresh]) {
        expect(await replica.vault.adapter.readBytes(name)).toEqual(expected);
        for (const old of [from, other, to]) {
          if (old !== name) expect(await replica.vault.adapter.exists(old)).toBe(false);
        }
      }
      // Only changed bytes and new conflict identities need an upload.
      expect(a.device.network.uploads.length + b.device.network.uploads.length).toBe(changed || deleted ? 2 : 1);
    });

    it.runIf(protocol === "v3").each(["rename", "create"])(
      "holds an occupied move destination when the %s arrives first", async first => {
        const source = "source.md";
        const to = "destination.md";
        const free = "free.md";
        const original = encode("original");
        const unrelated = encode("independent");
        const a = await setup();
        await a.vault.save(source, original);
        expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
        const b = await setup(undefined, { remote: a.remote });
        await b.runtime.pullOnlyOnce();
        await b.vault.save(source, original);
        await b.runtime.reconcileOnce();
        const [[initial]] = await b.store.readEntries(["all"]);
        const [moving, creating] = first === "rename" ? [a, b] : [b, a];
        await moveNote(moving, source, to, original);
        await creating.vault.save(to, unrelated);
        await b.runtime.reconcileOnce();
        expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
        const local = first === "rename" ? unrelated : original;
        const remote = first === "rename" ? original : unrelated;
        await b.runtime.syncOnce(undefined);
        expect(b.device.errors).toEqual([]);
        expect(await b.vault.adapter.readBytes(to)).toEqual(local);
        expect(await b.store.getCursor()).toBe(1);
        expect(await b.store.deferredFiles.list()).toMatchObject([{ path: to }]);
        expect(await b.store.listDirtyEntries()).toHaveLength(1);
        expect(b.device.network.uploads).toHaveLength(0);
        expect(b.device.network.sent.filter(frame => JSON.parse(frame).type === "commit_mutations")).toHaveLength(0);

        // Only the user can vacate an unrelated file's name.
        await moveNote(b, to, free, local);
        expect((await b.runtime.syncOnce(undefined)).complete, String(b.device.errors)).toBe(true);
        await a.runtime.pullOnlyOnce();
        for (const replica of [a, b]) {
          expect(await replica.vault.adapter.readBytes(to)).toEqual(remote);
          expect(await replica.vault.adapter.readBytes(free)).toEqual(local);
          expect(await replica.vault.adapter.exists(source)).toBe(false);
          expect(await replica.store.deferredFiles.list()).toEqual([]);
          const [rows] = await replica.store.readEntries(["all"]);
          expect(rows).toHaveLength(2);
          expect(rows.find(r => r.entryId === initial.entryId)?.localPath).toBe(first === "rename" ? to : free);
        }
      },
    );

    it.runIf(protocol === "v3")("preserves local edits while replaying a rename into a re-included folder", async () => {
      const sender = await setup();
      const bytes = Uint8Array.of(1, 2, 3);
      const to = "Archive/moved.png";
      await sender.vault.save(path, bytes);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote: sender.remote });
      await peer.runtime.pullOnlyOnce();
      peer.device.updateFileRules({ excludedFolders: ["Archive"] });
      const adapter = sender.vault.adapter;
      await sender.vault.save(to, bytes);
      await sender.vault.remove(path);
      await sender.device.change({
        operation: "rename", oldPath: path, path: to, fromIncluded: true,
        file: { stat: await adapter.statFile(to), currentStat: () => adapter.statFile(to), readBytes: () => adapter.readBytes(to) },
      });
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
      const edit = Uint8Array.of(3, 2, 1);
      await peer.vault.save(path, edit);
      peer.device.updateFileRules({ excludedFolders: [] });
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await peer.vault.adapter.readBytes(path)).toEqual(edit);
      expect(await peer.vault.adapter.exists(to)).toBe(false);
      expect(await peer.store.deferredFiles.list()).toMatchObject([{ path: to, revision: 2 }]);
      await peer.vault.save(path, bytes);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.vault.adapter.readBytes(to)).toEqual(bytes);
      expect(await peer.store.deferredFiles.list()).toEqual([]);
    });

    it.runIf(protocol === "v3")("recovers a lost v2 reply before sending a later offline save", async () => {
      const { seedLegacy } = await import("./legacy");
      const old = await setup();
      const submitted = encode("submitted");
      const latest = encode("newer offline save");
      await old.vault.save(path, submitted);
      await seedLegacy(server.baseUrl, old.remote, { [path]: submitted }, undefined, {
        async beforeCommit(dirty) {
          const { entryId, blobId, hash, createdAt } = dirty;
          await applyReconcileEntryUpdates(old.store, [{
            entryId, dirty,
            local: {
              entryId, path, blobId, hash, deleted: false, updatedAt: createdAt,
              localSize: submitted.length, localMtime: null,
            },
          }]);
        },
      });
      const [pending] = await old.store.listDirtyEntries();
      await old.close();
      const peer = await setup(undefined, old);
      peer.device.offline = true;
      const { adapter } = peer.vault;
      await peer.vault.save(path, latest);
      await peer.device.change({ operation: "modify", path, file: {
        stat: await adapter.statFile(path), currentStat: () => adapter.statFile(path), readBytes: () => adapter.readBytes(path),
      } });
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toEqual([pending]);
      peer.device.offline = false;
      for (let run = 0; run < 2; run++) {
        expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      }
      const commits = peer.device.network.sent.map(frame => JSON.parse(frame))
        .filter(frame => frame.type === "commit_mutations").flatMap(frame => frame.mutations);
      expect(commits).toMatchObject([{ entryId: pending.entryId, baseRevision: 1 }]);
      expect(commits[0].mutationId).not.toBe(pending.mutationId);
      expect(commits[0].contentRef.rootKind).toBe("block");
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.vault.adapter.readBytes(path)).toEqual(latest);
      const reader = await setup(undefined, { remote: old.remote });
      await reader.runtime.pullOnlyOnce();
      expect(await reader.vault.adapter.readBytes(path)).toEqual(latest);
    });

    it.runIf(protocol === "v3").each(["rename", "delete", "edit"])(
      "converts an unsent v2 %s once after restart", async kind => {
        const { seedLegacy } = await import("./legacy");
        const { createSyncCryptoContext } = await import("@synch/sync-runtime/testing/crypto");
        const old = await setup();
        const original = encode("original");
        const bytes = kind === "edit" ? encode("new bytes without a saved size") : original;
        const name = kind === "rename" ? "moved.png" : path;
        const deleted = kind === "delete";
        const op = deleted ? "delete" : "upsert";
        const entryId = crypto.randomUUID();
        const mutationId = crypto.randomUUID();
        if (!deleted) await old.vault.save(name, bytes);
        await seedLegacy(server.baseUrl, old.remote, { [path]: original }, undefined, {
          replace: { entryId, revision: 0 },
          async beforeCommit(base) {
            await old.store.upsertEntry({
              entryId, path, revision: 1, blobId: base.blobId, hash: base.hash, deleted: false, updatedAt: 1,
            });
            const blobId = deleted ? null : kind === "edit" ? crypto.randomUUID() : base.blobId;
            const digest = deleted ? null : hash(bytes);
            const cipher = createSyncCryptoContext(old.remote.key);
            try {
              const encryptedMetadata = await cipher.encryptMetadata(
                { path: name, hash: digest }, { entryId, revision: 2, op, blobId },
              );
              await applyReconcileEntryUpdates(old.store, [{
                entryId,
                local: {
                  entryId, path: deleted ? null : name, blobId, hash: digest, deleted,
                  updatedAt: 2, localMtime: null, localSize: null,
                },
                dirty: {
                  entryId, op, mutationId, baseRevision: 1, baseHash: base.hash, baseBlobId: base.blobId,
                  hash: digest, blobId, encryptedMetadata, createdAt: 2,
                },
              }]);
            } finally {
              cipher.dispose();
            }
          },
        });
        await old.store.setCursor(1);
        await old.close();
        const a = await setup(undefined, old);
        if (kind === "edit") {
          expect(await a.runtime.listBlockedSyncFiles()).toEqual([]);
          await a.runtime.startScheduledSync();
          await expect.poll(() => a.store.getCursor(), { timeout: 5000 }).toBe(2);
          await a.device.disconnect();
        }
        for (let run = 0; run < 2; run++) {
          expect((await a.runtime.syncOnce(undefined)).complete, String(a.device.errors)).toBe(true);
        }
        const commits = a.device.network.sent.map(frame => JSON.parse(frame))
          .filter(frame => frame.type === "commit_mutations").flatMap(frame => frame.mutations);
        expect(commits).toMatchObject([{ entryId, op, baseRevision: 1 }]);
        expect(commits[0].mutationId).not.toBe(mutationId);
        expect(commits[0]).not.toHaveProperty("blobId");
        if (kind !== "edit") expect(commits[0]).not.toHaveProperty("transferId");
        if (kind === "rename") expect(commits[0].contentRef.rootKind).toBe("whole");
        expect(await a.runtime.listBlockedSyncFiles()).toEqual([]);
        expect(await a.store.getCursor()).toBe(2);
        expect(await a.store.listDirtyEntries()).toEqual([]);
        const reader = await setup(undefined, { remote: a.remote });
        await reader.runtime.pullOnlyOnce();
        if (kind !== "edit") expect(await reader.vault.adapter.exists(path)).toBe(false);
        if (!deleted) expect(await reader.vault.adapter.readBytes(name)).toEqual(bytes);
      },
    );

    it.runIf(protocol === "v3")("keeps the v2 base after a watcher-late save during deletion", async () => {
      const { seedLegacy } = await import("./legacy");
      const peer = await setup();
      const original = encode("original");
      const saved = encode("modified");
      await seedLegacy(server.baseUrl, peer.remote, { [path]: original }, {
        path,
        async beforeDelete(entryId, blobId) {
          await peer.vault.save(path, original);
          await peer.store.upsertEntry({
            entryId, path, revision: 1, blobId, hash: hash(original), deleted: false, updatedAt: 1,
          });
          await peer.store.setCursor(1);
        },
      });
      peer.vault.duringNextMove(() => peer.vault.adapter.writeBinary(path, saved));
      await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await peer.vault.adapter.readBytes(path)).toEqual(saved);
      expect(await peer.store.getCursor()).toBe(1);
      await peer.runtime.reconcileOnce();
      expect(await peer.store.readEntries(["all"])).toMatchObject([[{
        pendingOp: "upsert", pendingBaseRevision: 1, pendingBaseHash: hash(original),
        localHash: hash(saved), remoteRevision: 1,
      }]]);
    });

    it.runIf(protocol === "v3")("rechecks a v2 deletion in trash after upgrading without a recorded size", async () => {
      const { seedLegacy } = await import("./legacy");
      const old = await setup();
      const files = old.vault.adapter;
      const bytes = new TextEncoder().encode("before upgrade");
      await seedLegacy(server.baseUrl, old.remote, { [path]: bytes }, {
        path,
        async beforeDelete(entryId, blobId) {
          await old.vault.save(path, bytes);
          await old.store.upsertEntry({
            entryId, path, revision: 1, blobId, hash: hash(bytes), deleted: false, updatedAt: 1, localSize: null,
          });
          await old.store.setCursor(1);
        },
      });
      await old.close();
      const move = files.moveVerifiedFile.bind(files);
      files.moveVerifiedFile = async (...args) => {
        expect(await move(...args)).toBe(true);
        return false; // The process stopped before recording completion.
      };
      const first = await setup(undefined, old);
      await expect(first.runtime.pullOnlyOnce()).rejects.toThrow("Pull incomplete");
      expect(await files.exists(path)).toBe(false);
      expect(await first.store.getCursor()).toBe(1);
      expect(await first.store.readEntries(["all"])).toMatchObject([[{ baseRevision: 1, localSize: bytes.length }]]);
      await first.close();
      files.moveVerifiedFile = move;
      const retry = await setup(undefined, first);
      const reads = retry.vault.reads.length;
      await retry.runtime.pullOnlyOnce();
      expect(retry.vault.reads.slice(reads)).toContainEqual({ api: "adapter", size: bytes.length });
      expect(await retry.store.getCursor()).toBe(2);
      expect(await retry.store.readEntries(["all"])).toMatchObject([[{ baseRevision: 2, baseDeleted: true }]]);
    });

    async function restorePair(size = 5, omitHash = false) {
      return seedRestoreHistory(await setup(), "history.md", size, omitHash);
    }

    async function seedRestoreHistory(a: Replica, name: string, size: number, omitHash: boolean) {
      const { seedLegacy } = await import("./legacy");
      const before = encode("old text\n");
      const current = new Uint8Array(size).fill(65);
      await seedLegacy(server.baseUrl, a.remote, { [name]: before }, undefined, { omitHash });
      await a.runtime.pullOnlyOnce();
      await a.vault.save(name, current);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const versions = async (client: Replica) => (await client.runtime.listEntryVersionsForPath(name, null, 25))!.versions;
      const source = (await versions(a)).find(v => v.sourceRevision === 1)!;
      expect(source).toMatchObject({ reason: "auto", contentRef: { rootKind: "whole" } });
      return { a, name, before, current, versions, source };
    }

    function restoreRequests(client: Replica) {
      return client.device.network.sent.map(frame => JSON.parse(frame))
        .filter(frame => frame.type === "commit_mutations")
        .flatMap(frame => frame.mutations)
        .filter(item => item.versionId);
    }

    async function deletedBatch(names: string[], large = false) {
      const a = await setup();
      const files = names.map((name, i) => ({
        name, bytes: large && !i ? new Uint8Array(8 * MiB + 1).fill(67) : encode(name + " contents"),
      }));
      for (const file of files) await a.vault.save(file.name, file.bytes);
      expect((await a.runtime.syncOnce(undefined)).complete, String(a.device.errors)).toBe(true);
      for (const file of files) await a.vault.remove(file.name);
      expect((await a.runtime.syncOnce(undefined)).complete, String(a.device.errors)).toBe(true);
      const page = await a.runtime.listDeletedEntries(null, 100);
      const entries = page.entries;
      if (page.hasMore) entries.push(...(await a.runtime.listDeletedEntries(page.nextBefore, 100)).entries);
      expect(entries).toHaveLength(names.length);
      const selected = names.map(name => entries.find(entry => entry.path === name)!);
      return { a, files, selected };
    }

    function restoreBatchSizes(client: Replica) {
      return client.device.network.sent.map(frame => JSON.parse(frame))
        .filter(frame => frame.type === "commit_mutations" && frame.mutations[0]?.versionId)
        .map(frame => frame.mutations.length);
    }

    it.runIf(protocol === "v3")("restores a deleted batch of legacy files on a new replica using the last names", async () => {
      const { seedLegacy } = await import("./legacy");
      const a = await setup();
      const name = "old.md";
      const finalPath = "moved.md";
      const bytes = encode("legacy note");
      await seedLegacy(server.baseUrl, a.remote, { [name]: bytes }, {
        path: name, finalPath, beforeDelete: async () => {},
      }, { omitHash: true });
      const { entries } = await a.runtime.listDeletedEntries(null, 25);
      expect(entries).toMatchObject([{ path: finalPath }]);
      expect(await a.runtime.restoreDeletedEntries(entries)).toEqual({ restored: 1, failures: [] });
      expect(await a.vault.adapter.readBytes(finalPath)).toEqual(bytes);
      expect(await a.vault.adapter.exists(name)).toBe(false);
      expect(restoreRequests(a)).toMatchObject([{ contentRef: { rootKind: "whole" } }]);
      expect(a.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("splits a deleted batch at 100 and refuses repeated selections", async () => {
      const { a, selected } = await deletedBatch(Array.from({ length: 101 }, (_, i) => "file-" + i + ".md"));
      const result = await a.runtime.restoreDeletedEntries([...selected, selected[0]]);
      expect(result.restored, JSON.stringify(result.failures)).toBe(101);
      expect(result.failures).toMatchObject([{ entryId: selected[0].entryId }]);
      expect(restoreBatchSizes(a)).toEqual([100, 1]);
      expect(new Set(restoreRequests(a).map(m => m.mutationId)).size).toBe(101);
      expect(await a.store.getCursor()).toBe(303);
    });

    it.runIf(protocol === "v3")("restores a deleted batch alongside occupied and stale files", async () => {
      const { a, files, selected } = await deletedBatch(["large.png", "note.md", "busy.md", "stale.md"], true);
      const peer = await setup(undefined, { remote: a.remote });
      expect(await peer.runtime.restoreDeletedEntries([selected[3]])).toEqual({ restored: 1, failures: [] });
      const local = encode("unsynced occupant");
      await a.vault.save(files[2].name, local);
      const uploads = a.device.network.uploads.length;
      const result = await a.runtime.restoreDeletedEntries(selected);
      expect(result.restored, JSON.stringify(result.failures)).toBe(2);
      expect(result.failures.map(item => item.entryId).sort()).toEqual(selected.slice(2).map(item => item.entryId).sort());
      expect(restoreBatchSizes(a)).toEqual([2]);
      expect(a.device.network.uploads).toHaveLength(uploads);
      expect(await a.vault.adapter.readBytes(files[2].name)).toEqual(local);
      await peer.runtime.pullOnlyOnce();
      for (const replica of [a, peer]) {
        for (const file of files.slice(0, 2)) {
          expect(hash(await replica.vault.adapter.readBytes(file.name))).toBe(hash(file.bytes));
        }
      }
    });

    it.runIf(protocol === "v3")("protects a live path not yet pulled when restoring a deleted batch", async () => {
      const { a, selected, files } = await deletedBatch(["reused.md", "free.md"]);
      const occupant = encode("recreated");
      await a.vault.save(files[0].name, occupant);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote: a.remote });
      expect(await peer.runtime.restoreDeletedEntries(selected)).toMatchObject({
        restored: 1, failures: [{ entryId: selected[0].entryId }],
      });
      expect(restoreBatchSizes(peer)).toEqual([1]);
      expect(await peer.vault.adapter.readBytes(files[0].name)).toEqual(occupant);
      expect(await peer.vault.adapter.readBytes(files[1].name)).toEqual(files[1].bytes);
    });

    async function disconnectBeforeRestore(a: Replica, selected: Awaited<ReturnType<typeof deletedBatch>>["selected"]) {
      const peer = await setup(undefined, { remote: a.remote });
      const result = await peer.device.network.controls.during("commit",
        () => peer.runtime.restoreDeletedEntries(selected),
        () => peer.device.network.close(),
      );
      expect(result.restored).toBe(0);
      expect(result.failures).toHaveLength(selected.length);
      await peer.close();
      return peer;
    }

    it.runIf(protocol === "v3")("leaves a disconnected deleted batch for explicit retry after ordinary pull", async () => {
      const { a, selected } = await deletedBatch(["unseen.md", "unseen2.md"]);
      const peer = await disconnectBeforeRestore(a, selected);
      const next = await setup(undefined, peer);
      await next.runtime.pullOnlyOnce();
      expect(await next.store.getCursor()).toBe(4);
      expect(restoreRequests(next)).toEqual([]);
      expect(await next.runtime.restoreDeletedEntries(selected)).toEqual({ restored: 2, failures: [] });
      expect(restoreRequests(next)).toEqual(restoreRequests(peer));
      expect(await next.store.getCursor()).toBe(6);
    });

    it.runIf(protocol === "v3")("does not rebase a deleted batch when a second deletion supersedes the first", async () => {
      const { a, selected, files } = await deletedBatch(["again.md"]);
      const peer = await disconnectBeforeRestore(a, selected);
      expect((await a.runtime.restoreDeletedEntries(selected)).restored).toBe(1);
      await a.vault.remove(files[0].name);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const next = await setup(undefined, peer);
      await next.runtime.pullOnlyOnce();
      expect(await next.store.getCursor()).toBe(4);
      expect((await next.runtime.restoreDeletedEntries(selected)).restored).toBe(0);
      expect(restoreRequests(next)).toHaveLength(0);
      const { entries } = await next.runtime.listDeletedEntries(null, 25);
      expect(entries).toMatchObject([{ entryId: selected[0].entryId, revision: 4 }]);
      expect(await next.runtime.restoreDeletedEntries(entries)).toEqual({ restored: 1, failures: [] });
      expect(restoreRequests(next)[0].mutationId).not.toBe(restoreRequests(peer)[0].mutationId);
      expect(await next.vault.adapter.readBytes(files[0].name)).toEqual(files[0].bytes);
    });

    it.runIf(protocol === "v3")("reconciles a deleted batch after interruption without a second commit", async () => {
      const { a, files, selected } = await deletedBatch(["one.md", "two.md"]);
      const transact = a.store.transactEntries.bind(a.store);
      let interrupted = false;
      a.store.transactEntries = async (reads, decide) => {
        if (reads.op === "commitPush" && restoreRequests(a).length) {
          interrupted = true;
          throw new Error("Interrupted batch installation");
        }
        return transact(reads, decide);
      };
      const first = await a.runtime.restoreDeletedEntries(selected);
      a.store.transactEntries = transact;
      expect(interrupted).toBe(true);
      expect(first.restored).toBe(0);
      expect(first.failures).toHaveLength(2);
      expect(restoreBatchSizes(a)).toEqual([2]);
      await a.close();
      const next = await setup(undefined, a);
      expect(await next.runtime.restoreDeletedEntries(selected)).toEqual({ restored: 2, failures: [] });
      expect(restoreBatchSizes(next)).toEqual([]);
      expect(await next.store.getCursor()).toBe(6);
      for (const file of files) expect(await next.vault.adapter.readBytes(file.name)).toEqual(file.bytes);
      const [rows] = await next.store.readEntries(["all"]);
      for (const row of rows) expect(row).not.toHaveProperty("v3RestoreIntent");
    });

    it.runIf(protocol === "v3")("reconciles a deleted batch when another peer wins one restore during commit", async () => {
      const { a, selected } = await deletedBatch(["won.md", "lost.md"]);
      const peer = await setup(undefined, { remote: a.remote });
      const restore = await a.device.network.controls.during("commit", () => a.runtime.restoreDeletedEntries(selected), async () => {
        expect(await peer.runtime.restoreDeletedEntries([selected[1]])).toEqual({ restored: 1, failures: [] });
      });
      expect(restore).toMatchObject({ restored: 1, failures: [{ entryId: selected[1].entryId }] });
      expect(restoreBatchSizes(a)).toEqual([2]);
      expect(await a.store.getCursor()).toBe(6);
    });

    it.runIf(protocol === "v3").each([5, 8 * MiB + 1])(
      "restores retained whole and v3 versions of %i bytes without uploading content", async size => {
        const { a, name, before, current, versions, source } = await restorePair(size);
        const peer = await setup(undefined, { remote: a.remote });
        await peer.runtime.pullOnlyOnce();
        const uploads = a.device.network.uploads.length;
        await a.runtime.restoreEntryVersionForPath(name, source);
        expect(await a.vault.adapter.readBytes(name)).toEqual(before);
        await peer.runtime.pullOnlyOnce();
        expect(await peer.vault.adapter.readBytes(name)).toEqual(before);
        const previous = (await versions(a)).find(v => v.sourceRevision === 2)!;
        expect(previous).toMatchObject({ reason: "before_restore", contentRef: { rootKind: size > 8 * MiB ? "manifest" : "block" } });
        await a.runtime.restoreEntryVersionForPath(name, previous);
        await peer.runtime.pullOnlyOnce();
        for (const replica of [a, peer]) {
          expect(hash(await replica.vault.adapter.readBytes(name))).toBe(hash(current));
          expect(await replica.store.getCursor()).toBe(4);
          expect(await replica.store.listDirtyEntries()).toEqual([]);
          const [rows] = await replica.store.readEntries(["all"]);
          expect(rows).toMatchObject([{ baseRevision: 4, baseHash: hash(current) }]);
          expect(rows[0]).not.toHaveProperty("v3RestoreIntent");
        }
        const restores = restoreRequests(a);
        expect(restores).toMatchObject([source, previous].map((v, index) => ({
          op: "upsert", versionId: v.versionId, baseRevision: index + 2, contentRef: v.contentRef,
        })));
        expect(restores[0].mutationId).not.toBe(restores[1].mutationId);
        for (const request of restores) {
          expect(request).not.toHaveProperty("transferId");
          expect(JSON.stringify(request)).not.toContain(name);
        }
        expect(a.device.network.uploads).toHaveLength(uploads);
        expect(a.device.errors).toEqual([]);
      },
    );

    it.runIf(protocol === "v3")("rechecks a version selected from a v2 listing before restoring it", async () => {
      const { a, name, source, before } = await restorePair();
      const selected = { ...source };
      delete selected.contentRef;
      delete selected.rootCipherBytes;
      await a.runtime.restoreEntryVersionForPath(name, selected);
      expect(restoreRequests(a)).toMatchObject([{
        versionId: source.versionId, contentRef: source.contentRef, baseRevision: 2,
      }]);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
    });

    it.runIf(protocol === "v3")("restores a legacy version without a digest only when its historical path is free", async () => {
      const { a, name, source, before, current } = await restorePair(5, true);
      const moved = "renamed.md";
      await moveNote(a, name, moved, current);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
      const occupant = encode("unrelated file");
      await a.vault.save(name, occupant);
      await expect(a.runtime.restoreEntryVersionForPath(moved, source)).rejects.toBeDefined();
      expect(restoreRequests(a)).toHaveLength(0);
      expect(await a.vault.adapter.readBytes(name)).toEqual(occupant);
      expect(await a.vault.adapter.readBytes(moved)).toEqual(current);
      await a.vault.remove(name);
      await a.runtime.restoreEntryVersionForPath(moved, source);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
      expect(await a.vault.adapter.exists(moved)).toBe(false);
      expect(restoreRequests(a)).toHaveLength(1);
    });

    it.runIf(protocol === "v3")("reuses the same restore request after restart before local installation", async () => {
      const { a, name, source, before } = await restorePair();
      const transact = a.store.transactEntries.bind(a.store);
      let interrupted = false;
      a.store.transactEntries = async (reads, decide) => {
        if (reads.op === "commitPush" && restoreRequests(a).length) {
          interrupted = true;
          throw new Error("Interrupted restore");
        }
        return transact(reads, decide);
      };
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      a.store.transactEntries = transact;
      expect(interrupted).toBe(true);
      expect(restoreRequests(a)).toHaveLength(1);
      await a.close();
      const next = await setup(undefined, a);
      await next.runtime.restoreEntryVersionForPath(name, source);
      expect(restoreRequests(next)).toEqual(restoreRequests(a));
      expect(await next.store.getCursor()).toBe(3);
      expect(await next.vault.adapter.readBytes(name)).toEqual(before);
      expect(next.device.network.uploads).toHaveLength(0);
    });

    it.runIf(protocol === "v3")("preserves version history and the installed file while the vault key is unavailable", async () => {
      const { a, name, source, current, before } = await restorePair();
      const rows = await a.store.readEntries(["all"]);
      a.device.key = null;
      await expect(a.runtime.previewEntryVersionForPath(name, source)).rejects.toBeDefined();
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      expect(restoreRequests(a)).toEqual([]);
      expect(await a.store.getCursor()).toBe(2);
      expect(await a.store.readEntries(["all"])).toEqual(rows);
      expect(await a.vault.adapter.readBytes(name)).toEqual(current);
      a.device.key = a.remote.key;
      await expect(a.runtime.previewEntryVersionForPath(name, source)).resolves.toMatchObject({ status: "text", text: "old text\n" });
      await a.runtime.restoreEntryVersionForPath(name, source);
      expect(await a.vault.adapter.readBytes(name)).toEqual(before);
      expect(restoreRequests(a)).toHaveLength(1);
    });

    it.runIf(protocol === "v3")("rejects foreign, missing and altered restore sources and protects local edits", async () => {
      const { a, name, source } = await restorePair();
      const other = await seedRestoreHistory(a, "other.md", 5, false);
      for (const invalid of [
        other.source,
        { ...source, versionId: other.source.versionId },
        { ...source, versionId: crypto.randomUUID() },
        { ...source, encryptedMetadata: other.source.encryptedMetadata },
        { ...source, rootCipherBytes: 1 },
      ]) {
        await expect(a.runtime.restoreEntryVersionForPath(name, invalid)).rejects.toBeDefined();
      }
      const edited = encode("unsynced");
      await a.vault.save(name, edited);
      await a.runtime.reconcileOnce();
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      expect(await a.vault.adapter.readBytes(name)).toEqual(edited);
      expect(restoreRequests(a)).toEqual([]);
      expect(await a.store.getCursor()).toBe(4);
    });

    it.runIf(protocol === "v3")("keeps an edit made while the server is receiving a restore", async () => {
      const { a, name, source } = await restorePair();
      const edited = encode("edit during restore");
      await a.device.network.controls.during("commit",
        async () => { await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined(); },
        () => a.vault.save(name, edited),
      );
      expect(await a.vault.adapter.readBytes(name)).toEqual(edited);
      expect(restoreRequests(a)).toHaveLength(1);
    });

    it.runIf(protocol === "v3")("never rebases a stale restore onto another device's edit", async () => {
      const { a, name, source } = await restorePair();
      const peer = await setup(undefined, { remote: a.remote });
      await peer.runtime.pullOnlyOnce();
      const newer = encode("updated by another device");
      await peer.vault.save(name, newer);
      expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
      await expect(a.runtime.restoreEntryVersionForPath(name, source)).rejects.toBeDefined();
      expect(restoreRequests(a)).toMatchObject([{ baseRevision: 2 }]);
      await a.runtime.pullOnlyOnce();
      expect(await a.vault.adapter.readBytes(name)).toEqual(newer);
      expect(await a.store.getCursor()).toBe(3);
      expect(restoreRequests(a)).toHaveLength(1);
    });

    it.runIf(protocol === "v3")("replays the original receipt when a later edit hides an interrupted acknowledgement", async () => {
      const b = await setup();
      const name = "receipt.md";
      const submitted = encode("submitted\n");
      const current = encode("updated by another device\n");
      await b.vault.save(name, submitted);
      const transact = b.store.transactEntries.bind(b.store);
      let interrupted = false;
      b.store.transactEntries = async (reads, decide) => {
        if (reads.op === "commitPush" && b.device.network.received.some(frame =>
          JSON.parse(frame).results?.[0]?.status === "accepted")) {
          interrupted = true;
          throw new Error("Interrupted acknowledgement");
        }
        return transact(reads, decide);
      };
      const result = await b.runtime.syncOnce(undefined);
      expect(interrupted).toBe(true);
      expect(result.complete).toBe(false);
      b.store.transactEntries = transact;
      await b.close();
      const a = await setup(undefined, { remote: b.remote });
      await a.runtime.pullOnlyOnce();
      await a.vault.save(name, current);
      expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);

      const next = await setup(undefined, b);
      expect((await next.runtime.syncOnce(undefined)).complete, String(next.device.errors)).toBe(true);
      const commits = (client: Replica) => client.device.network.sent
        .map(frame => JSON.parse(frame)).filter(frame => frame.type === "commit_mutations")
        .flatMap(frame => frame.mutations);
      expect(commits(b)).toHaveLength(1);
      expect(commits(next)).toEqual(commits(b));
      expect(next.device.network.uploads).toHaveLength(0);
      expect(await next.vault.adapter.readBytes(name)).toEqual(current);
      expect(await next.store.readEntries(["all"])).toMatchObject([[{ baseRevision: 2, dirty: false }]]);
      expect(await next.store.getCursor()).toBe(2);
      expect(await next.store.deferredFiles.list()).toEqual([]);
    });

    it.runIf(protocol === "v3").each([1, 2])(
      "recovers a rejected upload after %i remote edits and a late local save", async count => {
        const { seedLegacy } = await import("./legacy");
        const a = await setup();
        const name = "concurrent.md";
        const original = encode("first\nmiddle\nlast\n");
        await seedLegacy(server.baseUrl, a.remote, { [name]: original });
        const b = await setup(undefined, { remote: a.remote });
        for (const client of [a, b]) {
          await client.runtime.pullOnlyOnce();
          await client.vault.save(name, original);
          await client.runtime.reconcileOnce();
        }
        await b.vault.save(name, encode("first\nmiddle\nmine\n"));
        const result = await b.device.network.controls.during("commit", () => b.runtime.syncOnce(undefined), async () => {
          for (let revision = 1; revision <= count; revision++) {
            await a.vault.save(name, encode(`remote ${revision}\nmiddle\nlast\n`));
            expect((await a.runtime.syncOnce(undefined)).complete).toBe(true);
          }
          // Same length and mtime, no watcher event before the rejection.
          await b.vault.save(name, encode("first\nmiddle\nlate\n"), true);
        });
        expect(b.device.errors.map(String)).toEqual([]);
        expect(result.complete).toBe(true);
        const replies = b.device.network.received.flatMap(frame => JSON.parse(frame).results ?? []);
        expect(replies).toMatchObject([
          { status: "rejected", code: "stale_revision" },
          { status: "accepted", revision: count + 2 },
        ]);
        expect(replies[0].mutationId).not.toBe(replies[1].mutationId);
        expect(b.device.network.uploads).toHaveLength(2);
        await a.runtime.pullOnlyOnce();
        const merged = encode(`remote ${count}\nmiddle\nlate\n`);
        for (const client of [a, b]) {
          expect(await client.vault.adapter.readBytes(name)).toEqual(merged);
          const [rows] = await client.store.readEntries(["all"]);
          expect(rows).toMatchObject([{ baseRevision: count + 2, baseHash: hash(merged), dirty: false }]);
          expect(await client.store.deferredFiles.list()).toEqual([]);
        }
      },
    );

    it.runIf(protocol === "v3")("merges against a retained whole base after a constrained restart", async () => {
      const { seedLegacy } = await import("./legacy");
      const sender = await setup();
      const name = "merge.md";
      const encode = (s: string) => new TextEncoder().encode(s);
      const base = encode("one\ntwo\nthree\n");
      const mine = encode("mine\ntwo\nthree\n");
      const theirs = encode("one\ntwo\ntheirs\n");
      await seedLegacy(server.baseUrl, sender.remote, { [name]: base });
      const peer = await setup(8 * MiB, { remote: sender.remote });
      for (const client of [sender, peer]) {
        await client.runtime.syncOnce(undefined);
        await client.vault.save(name, client === sender ? theirs : mine);
        await client.runtime.reconcileOnce();
      }
      await sender.runtime.syncOnce(undefined);
      await peer.runtime.syncOnce(undefined);
      const [pending] = await peer.store.readEntries(["all"]);
      expect(pending).toMatchObject([{ dirty: true, baseRevision: 1, baseHash: hash(base), localHash: hash(mine) }]);
      await peer.close();
      const next = await setup(undefined, peer);
      await next.runtime.syncOnce(undefined);
      const [rows] = await next.store.readEntries(["all"]);
      expect(rows).toMatchObject([{ localHash: hash(encode("mine\ntwo\ntheirs\n")) }]);
    });

    it("reads once per snapshot across discovery, upload and live verification", async () => {
      const { device, vault, runtime, store } = await setup();
      const bytes = sample();
      await vault.save(path, bytes);
      const upload = { api: "adapter", size: bytes.length } as const;
      const expected: typeof vault.reads = [{ api: "vault", size: bytes.length }, upload];
      const sync = await device.network.controls.during("commit", () => runtime.syncOnce(undefined), () => {
        // V3 plans both blocks from one buffer, then verifies the live file.
        if (protocol === "v3") expected.push(upload);
        expect(vault.reads).toEqual(expected);
      });
      expect(sync.complete).toBe(true);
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

    it("syncs files at the bulk limit and one byte above alongside a note", async () => {
      // V2 holds plaintext plus three envelopes. V3 holds scratch, two
      // snapshots and four framed copies for an input below the block cap.
      const bulk = protocol === "v2" ? MiB + 3 * (MiB + 33) : 4 * MiB + 6 * MiB;
      const { device, runtime, store, vault, budget } = await setup(bulk);
      await vault.save("large.png", new Uint8Array(MiB + 1));
      await vault.save(path, new Uint8Array(MiB));
      await vault.save("note.md", new Uint8Array([65]));
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      expect(device.errors).toEqual([]);
      expect(vault.reads.some(read => read.size === MiB + 1)).toBe(true);
      const [rows] = await store.readEntries(["all"]);
      expect(rows).toHaveLength(3);
      expect(rows.map(row => row.localPath)).toEqual(expect.arrayContaining(["note.md", path, "large.png"]));
      expect(rows.every(row => !row.dirty)).toBe(true);
      expect(await vault.adapter.exists("large.png")).toBe(true);
      const metrics = runtime.admissionMetrics()!;
      expect(metrics.peakChargedBytes).toBeGreaterThanOrEqual(bulk);
      expect(metrics.peakChargedBytes).toBeLessThanOrEqual(budget.limit!);
      expect(metrics.peakLegacyOverageBytes).toBe(0);
      expect(metrics.peakExclusiveOverageBytes).toBe(0);
    });

    it("reprices a pending attachment when it outgrows the budget", async () => {
      const { runtime, vault, store, device } = await setup(10 * MiB);
      await vault.save(path, new Uint8Array(3));
      await runtime.reconcileOnce();
      vault.reads.length = 0;
      await vault.save(path, new Uint8Array(3 * MiB));
      await vault.save("note.md", Uint8Array.of(65));
      await runtime.syncOnce(undefined);
      expect(device.errors).toEqual([]);
      expect(vault.reads.some(read => read.size === 3 * MiB)).toBe(true);
      const [rows] = await store.readEntries(["all"]);
      expect(rows.find(row => row.localPath === "note.md")).toMatchObject({ baseRevision: 1, dirty: false });
      expect(rows.find(row => row.localPath === path)).toMatchObject({ dirty: false, baseRevision: 1, baseHash: hash(new Uint8Array(3 * MiB)) });
      expect(await vault.adapter.getFileSize(path)).toBe(3 * MiB);
    });

    const replacements = protocol === "v3" ? ["large.md"] : ["large.md", path];
    it.each(replacements)("round-trips a large snapshot through restart, watcher edit and replacement of %s", async name => {
      const bulk = 4 * MiB;
      const original = new Uint8Array(10 * MiB).fill(65);
      const first = await setup(bulk);
      await first.vault.save(name, original);
      await first.runtime.reconcileOnce();
      expect(await first.store.listDirtyEntries(10)).toHaveLength(1);
      await first.close();
      const sender = await setup(bulk, first);
      expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
      expect(sender.runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBeGreaterThan(0);
      const peer = await setup(bulk, { remote: first.remote });
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(hash(await peer.vault.adapter.readBytes(name))).toBe(hash(original));
      const edited = original.slice();
      edited[0] = 66;
      await peer.vault.save(name, edited);
      const adapter = peer.vault.adapter;
      await peer.device.change({ operation: "modify", path: name, file: {
        stat: await adapter.statFile(name), currentStat: () => adapter.statFile(name), readBytes: () => adapter.readBytes(name),
      } });
      expect(await peer.store.listDirtyEntries(10)).toMatchObject([{ hash: hash(edited) }]);
      await peer.close();
      const next = await setup(bulk, peer);
      expect((await next.runtime.syncOnce(undefined)).complete, String(next.device.errors)).toBe(true);
      expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);
      expect(hash(await sender.vault.adapter.readBytes(name))).toBe(hash(edited));
      for (const client of [sender, next]) {
        expect(await client.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
        expect(await client.store.listDirtyEntries(10)).toEqual([]);
        expect(client.runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
      }
    });

    it("verifies a large rename and deletion, resuming a published v3 move after restart", async () => {
      const bulk = 4 * MiB;
      const bytes = new Uint8Array(10 * MiB).fill(1);
      const to = "moved.png";
      const sender = await setup(bulk);
      await sender.vault.save(path, bytes);
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      let peer = await setup(bulk, { remote: sender.remote });
      expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
      const adapter = sender.vault.adapter;
      await sender.vault.save(to, bytes);
      await sender.vault.remove(path);
      await sender.device.change({
        operation: "rename", oldPath: path, path: to, fromIncluded: true,
        file: { stat: await adapter.statFile(to), currentStat: () => adapter.statFile(to), readBytes: () => adapter.readBytes(to) },
      });
      expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(true);

      const files = peer.vault.adapter;
      if (protocol === "v3") {
        const move = files.moveVerifiedFile.bind(files);
        files.moveVerifiedFile = async (...args) => {
          expect(await move(...args)).toBe(true);
          return false; // Published, but no receipt reached the runtime.
        };
        await peer.close();
        peer = await setup(bulk, peer);
        await peer.runtime.syncOnce(undefined);
        expect(await files.exists(to)).toBe(true);
        expect(await peer.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 1 });
        files.moveVerifiedFile = move;
        await peer.close();
        peer = await setup(bulk, peer);
      }
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(await files.exists(path)).toBe(false);
      expect(hash(await files.readBytes(to))).toBe(hash(bytes));
      expect(await peer.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 2 });
      await sender.vault.remove(to);
      await sender.device.change({ operation: "delete", path: to });
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(true);
      expect(await files.exists(to)).toBe(false);
      expect(await peer.store.readSyncConnection()).toMatchObject({ lastPulledCursor: 3 });
      if (protocol === "v3") {
        // The resumed move and deletion only need two file buffers.
        expect(peer.runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBe(mobile ? 8 * MiB : 0);
      }
      expect(peer.runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
    });

    it("defers an unstable scan, syncs its sibling and picks up the file on the next scan", async () => {
      const { runtime, vault, device, remote } = await setup();
      await vault.save(path, encode("waiting"));
      await vault.save("other.md", encode("ready"));
      const stat = vault.adapter.statFile.bind(vault.adapter);
      vault.adapter.statFile = async name => {
        const current = await stat(name);
        return current && name === path ? { ...current, mtime: current.mtime + 1 } : current;
      };
      const first = await runtime.syncOnce(undefined);
      expect(first.complete).toBe(false);
      expect(first.scan).toMatchObject({ filesScanned: 2, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 });
      expect(device.errors).toEqual([]);
      const log = device.diagnostics.getSnapshot().text;
      expect(log).toContain('file_snapshot_changed path="sample.png" stage="scan" check="listing"');
      expect(log).not.toContain("retry_scheduled");
      const peer = await setup(undefined, { remote });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.vault.adapter.readBytes("other.md")).toEqual(encode("ready"));
      vault.adapter.statFile = stat;
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(path)).toEqual(encode("waiting"));
    });

    it("syncs uploads and startup downloads when every stat reports a new ctime", async () => {
      const sender = await setup();
      const peer = await setup(undefined, { remote: sender.remote });
      for (const { vault } of [sender, peer]) {
        const storage = vault.plugin.app.vault.adapter;
        const stat = storage.stat.bind(storage);
        let clock = 100;
        storage.stat = async name => {
          const current = await stat(name);
          return current?.type === "file" ? { ...current, ctime: clock++ } : current;
        };
      }
      await sender.vault.save("note.md", encode("before"));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      await peer.runtime.syncOnce(undefined);
      await peer.vault.refreshIndex(["note.md"]);
      await peer.runtime.reconcileOnce();
      await peer.close();

      await sender.vault.save("note.md", encode("updated"));
      await sender.vault.save(path, encode("new attachment"));
      expect((await sender.runtime.syncOnce(undefined)).complete).toBe(true);
      const next = await setup(undefined, peer);
      await next.runtime.startScheduledSync();
      await next.runtime.drain();
      expect(await next.vault.adapter.readBytes("note.md")).toEqual(encode("updated"));
      expect(await next.vault.adapter.readBytes(path)).toEqual(encode("new attachment"));
      expect(await next.store.getCursor()).toBe(3);
      expect(sender.device.diagnostics.getSnapshot().text).toContain(
        'INFO file_snapshot_reverified path="note.md" stage="scan"',
      );
      expect(next.device.diagnostics.getSnapshot().text).toMatch(
        /INFO file_snapshot_reverified path="note\.md" stage="verify" expectedCtime=\d+ actualCtime=\d+ hashMatched=true/,
      );
      for (const { device } of [sender, peer, next]) {
        expect(device.errors).toEqual([]);
        expect(device.diagnostics.getSnapshot().text).not.toMatch(/file_snapshot_changed|retry_scheduled/);
      }
    });

    it("defers an unstable upload and publishes the other file without a global retry", async () => {
      const { runtime, vault, store, device, remote } = await setup();
      const bytes = encode("kept");
      await vault.save(path, bytes);
      await runtime.reconcileOnce();
      const stat = vault.adapter.statFile.bind(vault.adapter);
      let clock = 100;
      vault.adapter.statFile = async name => {
        const current = await stat(name);
        return current && name === path ? { ...current, mtime: clock++ } : current;
      };
      await vault.save("other.md", encode("ready"));
      expect((await runtime.syncOnce(undefined)).complete).toBe(false);
      expect(device.errors).toEqual([]);
      const log = device.diagnostics.getSnapshot().text;
      expect(log).toContain('file_snapshot_changed path="sample.png"');
      expect(log).toMatch(/expectedMtime=\d+ actualMtime=\d+/);
      expect(log).not.toContain("retry_scheduled");
      const [rows] = await store.readEntries(["all"]);
      expect(rows.find(row => row.localPath === path)).toMatchObject({ dirty: true, pendingBaseRevision: 0 });
      expect(rows.find(row => row.localPath === "other.md")).toMatchObject({ baseRevision: 1, dirty: false });
      vault.adapter.statFile = stat;
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(path)).toEqual(bytes);
      expect(await peer.vault.adapter.readBytes("other.md")).toEqual(encode("ready"));
    });

    it("defers an unstable download without advancing past it and resumes after restart", async () => {
      const sender = await setup();
      const name = "note.md";
      await sender.vault.save(name, encode("first"));
      await sender.runtime.syncOnce(undefined);
      const peer = await setup(undefined, { remote: sender.remote });
      await peer.runtime.syncOnce(undefined);
      await peer.vault.refreshIndex([name]);
      await peer.runtime.reconcileOnce();
      await sender.vault.save(name, encode("second"));
      await sender.runtime.syncOnce(undefined);
      await sender.vault.save("other.md", encode("other"));
      await sender.runtime.syncOnce(undefined);
      const adapter = peer.vault.adapter;
      const stat = adapter.statFile.bind(adapter);
      let clock = 200;
      adapter.statFile = async file => {
        const current = await stat(file);
        return current && file === name ? { ...current, mtime: clock++ } : current;
      };
      await peer.runtime.syncOnce(undefined);
      expect(peer.device.errors).toEqual([]);
      expect(peer.device.diagnostics.getSnapshot().text).toContain('file_snapshot_changed path="note.md"');
      expect(await adapter.readBytes(name)).toEqual(encode("first"));
      expect(await adapter.readBytes("other.md")).toEqual(encode("other"));
      expect(await peer.store.getCursor()).toBe(1);
      adapter.statFile = stat;
      await peer.close();
      const next = await setup(undefined, peer);
      await next.runtime.syncOnce(undefined);
      expect(await adapter.readBytes(name)).toEqual(encode("second"));
      expect(await next.store.getCursor()).toBe(3);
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
      const { device, runtime, store, vault, content, budget, remote } = await setup();
      // Before the startup scan, V3 defers unknown modifications to recover offline moves.
      // Exercise a live watcher so the edit itself must record the new bytes.
      await runtime.reconcileOnce();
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
        expect(await edit).toBe("ignored");
        expect(device.diagnostics.getSnapshot().text).toContain('stage="event" check="missing"');
        expect(vault.reads).toEqual([]);
        expect(await store.listDirtyEntries(10)).toEqual([]);
        return;
      }
      await edit;
      expect(vault.reads).toEqual([{ api: "adapter", size: changed.length }]);
      expect(await store.readEntries(["all"])).toMatchObject([[{ pendingHash: hash(changed), dirty: true }]]);
      expect((await runtime.syncOnce(undefined)).complete).toBe(true);
      const peer = await setup(undefined, { remote });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(path)).toEqual(changed);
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
      expect(await runtime.reconcileOnce()).toMatchObject({ filesQueuedForDelete: 0, filesQueuedForUpsert: 0 });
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
      it("uses the Obsidian snapshot reader with a v2 byte-only budget", async () => {
        const { vault, runtime, store } = await setup("legacy");
        const bytes = new Uint8Array(3 * MiB).fill(65);
        await vault.save(path, bytes);
        expect((await runtime.syncOnce(undefined)).complete).toBe(true);
        expect(vault.reads).toEqual([{ api: "vault", size: bytes.length }, { api: "adapter", size: bytes.length }]);
        expect(runtime.admissionMetrics()?.peakExclusiveOverageBytes).toBe(8 * MiB + 3 * 33);
        expect(runtime.admissionMetrics()?.peakLegacyOverageBytes).toBe(0);
        const [rows] = await store.readEntries(["all"]);
        expect(rows).toMatchObject([{ baseRevision: 1, baseHash: hash(bytes), dirty: false }]);
      });
    } else {
      it("installs a large v2 envelope through the Obsidian adapter and checks the live file", async () => {
        const { seedLegacy } = await import("./legacy");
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

      it.each([3, 10 * MiB])("observes a same-length save during a %i-byte commit", async length => {
        const { device, runtime, store, vault } = await setup(4 * MiB);
        await vault.save(path, new Uint8Array(length).fill(1));
        const replacement = new Uint8Array(length).fill(2);
        await device.network.controls.during("commit",
          () => runtime.syncOnce(undefined),
          () => vault.save(path, replacement, true),
        );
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
