import { it, expect } from "bun:test";
import { MiB, path, hash, settings, encode } from "./context";
import type { Context } from "./context";

export function settingsSync({ setup, protocol, baseUrl }: Context) {
  const enabled = { enabled: true, mainSettings: true };
  async function settingsPair() {
    const sender = await setup();
    sender.device.updateConfigRules(enabled);
    await sender.vault.adapter.mkdir(".obsidian");
    await sender.vault.save(settings, encode('{"id":1}'));
    await sender.vault.save(".obsidian/workspace.json", encode("private"));
    await sender.vault.save(".obsidian/plugins/synch/data.json", encode("private"));
    expect((await sender.runtime.syncOnce(undefined)).complete, String(sender.device.errors)).toBe(
      true,
    );
    expect(await sender.store.getCursor()).toBe(1);
    const peer = await setup(undefined, { remote: sender.remote });
    return { sender, peer };
  }

  it.runIf(protocol === "v3")(
    "syncs managed settings, replaces them conditionally and applies a deletion",
    async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await peer.vault.adapter.exists(".obsidian/workspace.json")).toBe(false);
      await sender.vault.save(settings, encode('{"id":22}'));
      expect(
        (await sender.runtime.syncOnce(undefined)).complete,
        String(sender.device.errors),
      ).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":22}'));
      await sender.vault.remove(settings);
      expect(
        (await sender.runtime.syncOnce(undefined)).complete,
        String(sender.device.errors),
      ).toBe(true);
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.getCursor()).toBe(3);
    },
  );

  it.runIf(protocol === "v3")(
    "replaces existing attachments across the manifest boundary",
    async () => {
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
    },
  );

  it.runIf(protocol === "v3")(
    "replaces binary theme assets in managed settings across the manifest boundary",
    async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      const asset = ".obsidian/themes/Example/image.bin";
      await sender.vault.adapter.mkdir(".obsidian/themes");
      await sender.vault.adapter.mkdir(".obsidian/themes/Example");
      for (const length of [3, 9 * MiB, 4]) {
        const bytes = new Uint8Array(length).fill(255);
        await sender.vault.save(asset, bytes);
        expect(
          (await sender.runtime.syncOnce(undefined)).complete,
          String(sender.device.errors),
        ).toBe(true);
        await peer.runtime.pullOnlyOnce();
        const received = await peer.vault.adapter.readBytes(asset);
        expect(received.length).toBe(length);
        expect(received.every((byte) => byte === 255)).toBe(true);
        expect(await peer.vault.adapter.interruptedWriteSize()).toBeNull();
      }
    },
  );

  it.runIf(protocol === "v3")(
    "stops publication of managed settings while checking the private copy",
    async () => {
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
    },
  );

  it.runIf(protocol === "v3")(
    "applies a managed settings deletion over a queued edit",
    async () => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      await peer.vault.save(settings, encode("local edit"));
      await peer.runtime.reconcileOnce();
      expect(await peer.store.listDirtyEntries()).toHaveLength(1);
      await sender.vault.remove(settings);
      await sender.runtime.syncOnce(undefined);
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
        true,
      );
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(2);
    },
  );

  it.runIf(protocol === "v3")(
    "restores managed settings when a category is enabled at the current cursor",
    async () => {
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
    },
  );

  it.runIf(protocol === "v3")(
    "adopts managed settings over an unsent first-scan draft",
    async () => {
      const { peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.vault.adapter.mkdir(".obsidian");
      await peer.vault.save(settings, encode("device defaults"));
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
        true,
      );
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await peer.store.getCursor()).toBe(1);
      expect(await peer.store.listDirtyEntries()).toEqual([]);
      expect(peer.device.network.uploads).toHaveLength(0);
    },
  );

  it.runIf(protocol === "v3")(
    "automatically recovers managed settings after a canceled deletion and restart",
    async () => {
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
      expect(
        (await resumed.runtime.syncOnce(undefined)).complete,
        String(resumed.device.errors),
      ).toBe(true);
      expect(await resumed.vault.adapter.readBytes(settings)).toEqual(encode('{"id":1}'));
      expect(await resumed.store.getCursor()).toBe(1);
      expect(resumed.device.network.uploads).toHaveLength(0);
    },
  );

  it.runIf(protocol === "v3")(
    "accepts a remote deletion of managed settings after canceling the local delete",
    async () => {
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
      expect((await peer.runtime.syncOnce(undefined)).complete, String(peer.device.errors)).toBe(
        true,
      );
      expect(await peer.vault.adapter.exists(settings)).toBe(false);
      expect(await peer.store.getCursor()).toBe(2);
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(peer.device.network.uploads).toHaveLength(0);
    },
  );

  it.runIf(protocol === "v3")(
    "retries managed settings after publishing a v2 file without a metadata hash",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const peer = await setup();
      peer.device.updateConfigRules(enabled);
      await seedLegacy(baseUrl(), peer.remote, { [settings]: encode("first") });
      await peer.runtime.pullOnlyOnce();
      const first = await peer.store.getEntryByPath(settings);
      if (!first) throw new Error("Missing legacy settings");
      const bytes = encode("legacy");
      await seedLegacy(baseUrl(), peer.remote, { [settings]: bytes }, undefined, {
        replace: { entryId: first.entryId, revision: 1 },
        omitHash: true,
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
    },
  );

  it.runIf(protocol === "v3")(
    "filters private v2 paths and restores only allowed managed settings",
    async () => {
      const { seedLegacy } = await import("../legacy");
      const peer = await setup();
      const privatePaths = [
        ".obsidian/workspace.json",
        ".obsidian/workspace-mobile.json",
        ".obsidian/plugins/synch/data.json",
        ".obsidian/plugins/Synch/main.js",
      ];
      await seedLegacy(baseUrl(), peer.remote, {
        ...Object.fromEntries(privatePaths.map((path) => [path, encode("private")])),
        [settings]: encode("previous"),
      });
      peer.device.updateConfigRules({
        ...enabled,
        communityPluginFiles: true,
        communityPluginData: true,
      });
      await peer.runtime.pullOnlyOnce();
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(encode("previous"));
      for (const path of privatePaths) expect(await peer.vault.adapter.exists(path)).toBe(false);
      expect(await peer.store.deferredFiles.list()).toEqual([]);
      expect(await peer.store.getCursor()).toBe(5);
    },
  );

  it.runIf(protocol === "v3").each(["edit", "disable"])(
    "protects managed settings during download on %s",
    async (action) => {
      const { sender, peer } = await settingsPair();
      peer.device.updateConfigRules(enabled);
      await peer.runtime.pullOnlyOnce();
      await sender.vault.save(settings, encode('{"id":2}'));
      await sender.runtime.syncOnce(undefined);
      await peer.device.network.controls.during(
        "download",
        async () => {
          await expect(peer.runtime.pullOnlyOnce()).rejects.toThrow();
        },
        async () => {
          if (action === "disable") peer.device.updateConfigRules({ mainSettings: false });
          else await peer.vault.save(settings, encode('{"id":3}'));
        },
      );
      expect(await peer.vault.adapter.readBytes(settings)).toEqual(
        encode(action === "edit" ? '{"id":3}' : '{"id":1}'),
      );
      expect(await peer.store.getCursor()).toBe(1);
    },
  );
}
