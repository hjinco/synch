import { createVault, openVault } from "@synch/sync-testkit/account";
import { suiteAccount } from "../../harness/server";
import { describe, expect, it } from "bun:test";
import { recordPass } from "../../harness/coverage";
import { executeActions, expectIdentities, fileBytes, sharedScenarios } from "../../harness/scenarios";
import { cli } from "./cli";
import { pluginPeer } from "./plugin-peer";
import { pluginDevice, pluginFiles } from "./plugin-device";
import { checkFiles, nativeDevice } from "./native-device";

const account = suiteAccount();

type PluginPeer = Awaited<ReturnType<typeof pluginPeer>>;
type Scenario = typeof sharedScenarios[number];

// Read physical files and the persisted entries independently of the running plugin.
async function expectPluginFiles(peer: Omit<PluginPeer, "restart">, files: Scenario["initial"], cursor: number) {
  const actual = await pluginFiles(peer);
  expect([...actual.keys()].sort()).toEqual(files.map(file => file.path).sort());
  expect(await peer.store.getCursor()).toBe(cursor);
  expect(await peer.pending()).toBe(false);
  expect(peer.errors).toEqual([]);
  const ids = new Map<string, string>();
  for (const { path, content } of files) {
    expect(actual.get(path), path).toEqual(Buffer.from(content));
    const id = (await peer.store.getEntryByPath(path))?.entryId;
    if (!id) throw new Error(`Missing identity for ${path}`);
    ids.set(path, id);
  }
  expect(new Set(ids.values()).size).toBe(ids.size);
  return ids;
}

async function setup(name: string) {
  const scenario = sharedScenarios.find(test => test.name === name);
  if (!scenario) throw new Error(`Missing shared scenario ${name}`);
  const { baseUrl, cookie, bearer } = account();
  if (!bearer) throw new Error("Missing local test session");
  const remote = await createVault(baseUrl, cookie);
  const plugin = await pluginPeer(baseUrl, bearer, remote, "plugin");
  await plugin.connect();
  await plugin.waitForSync(0);
  for (const { path, content } of scenario.initial) await plugin.vault.save(path, fileBytes(content));
  await plugin.waitForSync(scenario.initial.length);
  const before = await plugin.store.getCursor();
  const originals = await expectPluginFiles(plugin, scenario.initial, before);
  const freshPeer = async (name = "fresh") => pluginPeer(baseUrl, bearer, await openVault(baseUrl, cookie, remote.id), name);
  return { scenario, plugin, before, originals, freshPeer, baseUrl, bearer, remote };
}

describe("plugin", () => {
  const supported = new Set(["write", "writeUnnoticed", "manualSync", "rename", "delete", "reopen"]);
  for (const { name } of sharedScenarios.filter(s => s.actions.every(action => supported.has(action.op)))) {
    it(`shared sync / ${name}`, async () => {
      const { scenario, plugin, before, originals, freshPeer } = await setup(name);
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
      await Promise.all(all.map(device => device.current.waitForSync(cursor)));
      const ids = await expectPluginFiles(all[0].current, scenario.expected, cursor);
      expectIdentities(scenario, originals, ids);
      for (const device of all.slice(1)) {
        expect(await expectPluginFiles(device.current, scenario.expected, cursor)).toEqual(ids);
      }
      recordPass("plugin", name);
    });
  }
});

describe("native + plugin", () => {
  const name = "independent-offline-restarts";
  it(`shared sync / ${name}`, async () => {
    const { scenario, plugin, before, originals, freshPeer, baseUrl, bearer, remote } = await setup(name);
    expect(scenario.devices).toEqual(["a", "b"]);
    expect(scenario.sync).toBe("together");
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    expect(await native.pull()).toBe(before);
    await checkFiles(native, scenario.initial);
    plugin.disconnect();
    const obsidian = await pluginDevice(plugin);
    await executeActions(scenario, new Map([
      ["a", nativeDevice(native, scenario.initial, before)],
      ["b", obsidian],
    ]));
    expect(obsidian.current).not.toBe(plugin);
    const [synced] = await Promise.all([native.sync(), obsidian.reconnect()]);
    expect(synced.metrics.stageTimings.http.calls).toBeGreaterThan(0);
    const cursor = before + scenario.changes;
    const state = native.report(await native.command(["pull"]));
    expect(state).toMatchObject({ cursor, pending: false, uploads: 0, commits: 0 });
    await obsidian.current.waitForSync(cursor);
    await checkFiles(native, scenario.expected);
    const ids = await expectPluginFiles(obsidian.current, scenario.expected, cursor);
    expect(state.ids).toEqual(Object.fromEntries(ids));
    expectIdentities(scenario, originals, ids);

    const fresh = await freshPeer();
    await fresh.connect();
    await fresh.waitForSync(cursor);
    expect(await expectPluginFiles(fresh, scenario.expected, cursor)).toEqual(ids);
    expect(fresh.network.uploads).toHaveLength(0);
    expect(fresh.network.commitSizes).toHaveLength(0);
    recordPass("native-plugin", name);
  });
});

describe("plugin lifecycle", () => {
  const bytes = (value: string) => new TextEncoder().encode(value);

  it("restores an offline move before scanning a replacement at the original path", async () => {
    const { plugin, before, originals, freshPeer } = await setup("automatic-save");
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
    expect(await expectPluginFiles(reader, [{ path: "note.md", content: "before" }], before)).toEqual(originals);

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
    const { plugin, before, originals, freshPeer } = await setup("independent-offline-restarts");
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
    const { plugin, before, originals, freshPeer } = await setup("automatic-save");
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
