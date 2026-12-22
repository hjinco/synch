import { createVault, openVault } from "@synch/sync-testkit/account";
import { suiteAccount } from "../../harness/server";
import { describe, expect, it } from "bun:test";
import { recordPass } from "../../harness/coverage";
import { expectIdentities, sharedScenarios } from "../../harness/scenarios";
import { cli } from "./cli";
import { pluginPeer } from "./plugin-peer";

const account = suiteAccount();

type PluginPeer = Awaited<ReturnType<typeof pluginPeer>>;
type Scenario = typeof sharedScenarios[number];

function text(content: string | number[]) {
  if (typeof content !== "string") throw new Error("Expected a text file in the platform sample");
  return content;
}

// Read physical files and the persisted entries independently of the running plugin.
async function expectPluginFiles(peer: Omit<PluginPeer, "restart">, files: Scenario["initial"], cursor: number) {
  const { files: paths } = await peer.vault.storage.list("");
  expect(paths.sort()).toEqual(files.map(file => file.path).sort());
  expect(await peer.store.getCursor()).toBe(cursor);
  expect(await peer.pending()).toBe(false);
  expect(peer.errors).toEqual([]);
  const ids = new Map<string, string>();
  for (const { path, content } of files) {
    expect(new Uint8Array(await peer.vault.storage.readBinary(path)), path).toEqual(new TextEncoder().encode(text(content)));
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
  for (const { path, content } of scenario.initial) await plugin.vault.save(path, new TextEncoder().encode(text(content)));
  await plugin.waitForSync(scenario.initial.length);
  const before = await plugin.store.getCursor();
  const originals = await expectPluginFiles(plugin, scenario.initial, before);
  const freshPeer = async (name = "fresh") => pluginPeer(baseUrl, bearer, await openVault(baseUrl, cookie, remote.id), name);
  return { scenario, plugin, before, originals, freshPeer, baseUrl, bearer, remote };
}

describe("plugin", () => {
  for (const name of ["automatic-save", "four-automatic-replicas"]) {
    it(`shared sync / ${name}`, async () => {
      const { scenario, plugin, before, originals, freshPeer } = await setup(name);
      expect(scenario.sync).toBe("automatic");
      const [save] = scenario.actions;
      if (scenario.actions.length !== 1 || save.op !== "write") throw new Error("Expected one observed save");
      // Each plugin runs its own startup and registers its own Obsidian listeners.
      const replicas: PluginPeer[] = [];
      for (const id of scenario.devices) replicas.push(id === save.device ? plugin : await freshPeer(id));
      await Promise.all(replicas.filter(peer => peer !== plugin).map(peer => peer.connect()));
      await Promise.all(replicas.map(peer => peer.waitForSync(before)));
      for (const peer of replicas) expect(await expectPluginFiles(peer, scenario.initial, before)).toEqual(originals);
      await plugin.vault.save(save.path, new TextEncoder().encode(text(save.content)));
      const cursor = before + scenario.changes;
      await Promise.all(replicas.map(peer => peer.waitForSync(cursor)));
      const ids = await expectPluginFiles(plugin, scenario.expected, cursor);
      expectIdentities(scenario, originals, ids);
      for (const peer of replicas) {
        if (peer !== plugin) expect(await expectPluginFiles(peer, scenario.expected, cursor)).toEqual(ids);
      }
      recordPass("plugin", name);
    });
  }
});

describe("native + plugin", () => {
  const name = "independent-offline-restarts";
  it(`shared sync / ${name}`, async () => {
    const { scenario, plugin, before, originals, freshPeer, baseUrl, bearer, remote } = await setup(name);
    // The mixed sample assigns one CLI and one plugin to these specific roles.
    expect(scenario.devices).toEqual(["a", "b"]);
    expect(scenario.sync).toBe("together");
    const native = await cli(baseUrl, bearer, remote.id);
    expect(await native.pull()).toBe(before);
    plugin.disconnect();

    let reopened: Awaited<ReturnType<typeof plugin.restart>> | undefined;
    for (const action of scenario.actions) {
      if ("path" in action && /[/\\]|^\.\.?$/.test(action.path)) throw new Error("Expected a file at the vault root");
      if (action.device === "a" && action.op === "delete") {
        await native.remove(action.path);
      } else if (action.op === "write") {
        if (action.device === "a") await native.write(action.path, text(action.content));
        else await plugin.vault.save(action.path, new TextEncoder().encode(text(action.content)));
      } else if (action.device === "a" && action.op === "reopen") {
        // Each CLI invocation opens the same on-disk vault in a fresh process.
        expect(await native.offlineScan()).toMatchObject({ pending: true, uploads: 0, commits: 0, cursor: before });
      } else if (action.device === "b" && action.op === "reopen") {
        // A scan on restart must not mask a dropped Obsidian event.
        await expect.poll(plugin.pending).toBe(true);
        await plugin.expectOffline();
        reopened = await plugin.restart();
        expect(await reopened.pending()).toBe(true);
      } else {
        throw new Error(`Unsupported action on ${action.device}: ${action.op}`);
      }
    }
    if (!reopened) throw new Error("Expected a plugin restart");
    await Promise.all([native.sync(), reopened.connect()]);
    const cursor = before + scenario.changes;
    expect(await native.pull()).toBe(cursor);
    await reopened.waitForSync(cursor);
    expect(await native.listRootFiles()).toEqual(scenario.expected.map(file => file.path).sort());
    for (const { path, content } of scenario.expected) expect(await native.text(path), path).toBe(text(content));
    const ids = await expectPluginFiles(reopened, scenario.expected, cursor);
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
