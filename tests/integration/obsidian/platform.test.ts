import { describe, expect, it } from "bun:test";
import { recordPass } from "../../harness/coverage";
import { executeActions, expectIdentities, fixtureFiles, sharedScenarios } from "../../harness/scenarios";
import { expectReplicas } from "../../harness/observations";
import { observePlugin, pluginDevice } from "../../harness/clients/plugin-device";
import { expectPluginFiles, setupPluginVault, verifyPluginRecovery } from "../../harness/clients/plugin-scenario";

describe("plugin", () => {
  const supported = new Set(["write", "writeUnnoticed", "manualSync", "rename", "delete", "reopen"]);
  for (const scenario of sharedScenarios.filter(s => s.actions.every(action => supported.has(action.op)))) {
    it(`shared sync / ${scenario.name}`, async () => {
      const { plugin, before, originals, freshPeer } = await setupPluginVault(scenario.initial);
      const replicas = new Map<string, Awaited<ReturnType<typeof pluginDevice>>>();
      for (const id of scenario.devices) {
        const peer = id === scenario.devices[0] ? plugin : await freshPeer(id);
        if (peer !== plugin) await peer.connect();
        await peer.waitForSync(before);
        expect(await expectPluginFiles(peer, scenario.initial, before)).toEqual(originals);
        if (scenario.sync !== "automatic") peer.disconnect();
        replicas.set(id, await pluginDevice(peer));
      }
      await executeActions(scenario, replicas);
      const all = [...replicas.values()];
      if (scenario.sync === "together") await Promise.all(all.map(device => device.reconnect()));
      else if (Array.isArray(scenario.sync)) {
        for (const id of scenario.sync) await replicas.get(id)!.reconnect();
      }
      const cursor = before + scenario.changes;
      const peers = all.map(device => device.current);
      await Promise.all(peers.map(peer => peer.waitForSync(cursor)));
      const ids = expectReplicas(await Promise.all(peers.map(observePlugin)), fixtureFiles(scenario.expected), cursor);
      expectIdentities(scenario, originals, ids);
      await verifyPluginRecovery(peers, freshPeer, scenario, cursor, ids);
      recordPass("plugin", scenario.name);
    });
  }
});

describe("plugin lifecycle", () => {
  const initial = [{ path: "note.md", content: "before" }];
  const bytes = (value: string) => new TextEncoder().encode(value);

  it("detects an unreported save without repairing it during observation", async () => {
    const { plugin, before, originals, freshPeer } = await setupPluginVault(initial);
    const reader = await freshPeer();
    await reader.connect();
    await reader.waitForSync(before);
    const uploaded = plugin.network.uploads.length;
    const committed = plugin.network.commitSizes.length;
    await plugin.vault.storage.writeBinary("note.md", bytes("draft").buffer);
    const expected = [{ path: "note.md", content: "draft" }];
    await expect(expectPluginFiles(plugin, expected, before)).rejects.toThrow("stale file contents at note.md");
    expect(plugin.network.uploads).toHaveLength(uploaded);
    expect(plugin.network.commitSizes).toHaveLength(committed);
    expect(await expectPluginFiles(reader, initial, before)).toEqual(originals);
    await plugin.sync();
    await reader.waitForSync(before + 1);
    expect(await expectPluginFiles(reader, expected, before + 1)).toEqual(originals);
  });

  it("restores an offline move before scanning a replacement at the original path", async () => {
    const { plugin, before, originals, freshPeer } = await setupPluginVault(initial);
    const reader = await freshPeer("reader");
    await reader.connect();
    await reader.waitForSync(before);
    const offline = await plugin.restart({ offline: true });
    await offline.connect();
    expect(offline.state()).toBe("offline");
    await offline.vault.rename("note.md", "moved.md");
    await offline.vault.save("moved.md", bytes("edited while offline"));
    await offline.vault.save("note.md", bytes("replacement"));
    expect(await offline.store.getCursor()).toBe(before);
    expect(offline.network.sent).toHaveLength(0);
    expect(await expectPluginFiles(reader, initial, before)).toEqual(originals);

    offline.resume();
    const expected = [
      { path: "moved.md", content: "edited while offline" },
      { path: "note.md", content: "replacement" },
    ];
    const cursor = before + 2;
    await Promise.all([offline.waitForSync(cursor), reader.waitForSync(cursor)]);
    const ids = await expectPluginFiles(reader, expected, cursor);
    expect(ids.get("moved.md")).toBe(originals.get("note.md"));
    expect(ids.get("note.md")).not.toBe(originals.get("note.md"));
    expect(await expectPluginFiles(offline, expected, cursor)).toEqual(ids);
  });

  it.each(["direct", "two-step"])("preserves a %s move over a deleted file after an edit and reload", async route => {
    const { plugin, before, originals, freshPeer } = await setupPluginVault([
      { path: "keep.md", content: "before" },
      { path: "old.md", content: "remove me" },
    ]);
    const loading = await plugin.restart();
    await loading.vault.remove("old.md");
    if (route === "two-step") await loading.vault.rename("keep.md", "temporary.md");
    await loading.vault.rename(route === "two-step" ? "temporary.md" : "keep.md", "old.md");
    await loading.vault.save("old.md", bytes("changed after the move"));
    await loading.stop();
    expect(loading.network.commitSizes).toHaveLength(0);

    const reopened = await plugin.restart();
    await reopened.connect();
    const cursor = before + 2;
    await reopened.waitForSync(cursor);
    const expected = [{ path: "old.md", content: "changed after the move" }];
    const ids = await expectPluginFiles(reopened, expected, cursor);
    expect(ids.get("old.md")).toBe(originals.get("keep.md"));
    const fresh = await freshPeer();
    await fresh.connect();
    await fresh.waitForSync(cursor);
    expect(await expectPluginFiles(fresh, expected, cursor)).toEqual(ids);
    expect(fresh.network.commitSizes).toHaveLength(0);
  });

  it("ignores a late layout callback from an unloaded instance", async () => {
    const { plugin, before, originals, freshPeer } = await setupPluginVault(initial);
    const layout = Promise.withResolvers<void>();
    const previous = await plugin.restart({ layout: layout.promise });
    await previous.stop();
    const current = await plugin.restart();
    await current.connect();
    await current.waitForSync(before);
    layout.resolve();
    await previous.layoutReady;
    await current.vault.save("note.md", bytes("after reload"));
    await current.waitForSync(before + 1);
    const reader = await freshPeer();
    await reader.connect();
    await reader.waitForSync(before + 1);
    expect(await expectPluginFiles(reader, [{ path: "note.md", content: "after reload" }], before + 1)).toEqual(originals);
    expect(previous.network.sent).toHaveLength(0);
    expect(previous.errors).toEqual([]);
  });
});
