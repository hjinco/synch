import { describe, expect, it } from "bun:test";
import { recordPass } from "../../contracts/typescript/coverage";
import {
  executeActions,
  expectIdentities,
  fixtureFiles,
  sharedScenarios,
} from "../../contracts/typescript/runner";
import { expectReplicas } from "../../harness/observations";
import { observePlugin, pluginDevice } from "../../harness/clients/plugin-device";
import { cli } from "../../harness/clients/cli";
import { catchUp, nativeDevice, observeNative, quiet } from "../../harness/clients/native-device";
import { setupPluginVault, verifyPluginRecovery } from "../../harness/clients/plugin-scenario";

describe("native + plugin", () => {
  it("converges on one conflict name when CLI and plugin publish independent creates", async () => {
    const { plugin, baseUrl, bearer, remote } = await setupPluginVault([]);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    const offline = nativeDevice(native, [], 0);
    await offline.write("note.md", Buffer.from("cli"));
    await offline.reopen();
    const nativeId = (await native.inspect()).entries[0].id;
    let pluginId = "";
    await native.during("upload", async () => {
      await plugin.vault.save("note.md", Buffer.from("plugin"));
      await plugin.waitForSync(1);
      pluginId = (await observePlugin(plugin)).entries[0].id;
    });
    await plugin.waitForSync(3);
    const cliFirst = nativeId < pluginId;
    const copy = `note (conflict ${cliFirst ? pluginId : nativeId}).md`;
    const files = fixtureFiles([
      { path: "note.md", content: cliFirst ? "cli" : "plugin" },
      { path: copy, content: cliFirst ? "plugin" : "cli" },
    ]);
    const ids = expectReplicas(
      [await observeNative(native), await observePlugin(plugin)],
      files,
      3,
    );
    expect(ids.get("note.md")).toBe(cliFirst ? nativeId : pluginId);
    expect(ids.get(copy)).toBe(cliFirst ? pluginId : nativeId);
    await quiet(native, "sync", 3);
  });

  it("keeps an offline CLI draft when a plugin moves a note to its path", async () => {
    const initial = [{ path: "old.md", content: "original" }];
    const { plugin, before, originals, baseUrl, bearer, remote } = await setupPluginVault(initial);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", before);
    const offline = nativeDevice(native, initial, before);
    await offline.write("note.md", Buffer.from("draft"));
    await offline.reopen();
    await plugin.vault.rename("old.md", "note.md");
    await plugin.waitForSync(before + 1);

    await native.sync();
    const observed = await observeNative(native);
    const copy = [...observed.files.keys()].find((path) => path.startsWith("note (conflict "));
    if (!copy) throw new Error("Missing displaced draft");
    await plugin.waitForSync(before + 2);
    const files = fixtureFiles([
      { path: "note.md", content: "original" },
      { path: copy, content: "draft" },
    ]);
    const ids = expectReplicas([observed, await observePlugin(plugin)], files, before + 2);
    expect(ids.get("note.md")).toBe(originals.get("old.md"));
    expect(ids.get(copy)).not.toBe(originals.get("old.md"));
    await quiet(native, "sync", before + 2);
  });

  it("keeps both histories across an offline CLI swap and a later plugin save", async () => {
    const initial = [
      { path: "a.md", content: "left" },
      { path: "b.md", content: "right" },
    ];
    const { plugin, before, originals, freshPeer, baseUrl, bearer, remote } =
      await setupPluginVault(initial);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", before);
    const reader = await freshPeer("offline");
    await reader.connect();
    await reader.waitForSync(before);
    reader.disconnect();
    await reader.expectOffline();

    const offline = nativeDevice(native, initial, before);
    await offline.rename("a.md", "temp.md");
    await offline.rename("b.md", "a.md");
    await offline.rename("temp.md", "b.md");
    await offline.reopen();
    await native.sync();
    await plugin.waitForSync(before + 2);
    await plugin.vault.save("a.md", Buffer.from("edited right"));
    const cursor = before + 3;
    await plugin.waitForSync(cursor);
    await reader.reconnect();
    await reader.waitForSync(cursor);
    await quiet(native, "pull", cursor);
    const files = fixtureFiles([
      { path: "a.md", content: "edited right" },
      { path: "b.md", content: "left" },
    ]);
    const ids = expectReplicas(
      [await observeNative(native), await observePlugin(plugin), await observePlugin(reader)],
      files,
      cursor,
    );
    expect(ids.get("a.md")).toBe(originals.get("b.md"));
    expect(ids.get("b.md")).toBe(originals.get("a.md"));
    await quiet(native, "sync", cursor);
  });

  it("preserves file identities when offline clients miss a three-file rename cycle", async () => {
    const { plugin, before, originals, freshPeer, baseUrl, bearer, remote } =
      await setupPluginVault([
        { path: "a.md", content: "left" },
        { path: "b.md", content: "right" },
        { path: "c.md", content: "third" },
      ]);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", before);
    const reader = await freshPeer("offline");
    await reader.connect();
    await reader.waitForSync(before);
    reader.disconnect();
    await reader.expectOffline();

    let cursor = before;
    for (const [from, to] of [
      ["a.md", "temp.md"],
      ["b.md", "a.md"],
      ["c.md", "b.md"],
      ["temp.md", "c.md"],
    ]) {
      await plugin.vault.rename(from, to);
      await plugin.waitForSync(++cursor);
    }
    await quiet(native, "pull", cursor);
    await reader.reconnect();
    await reader.waitForSync(cursor);
    const files = fixtureFiles([
      { path: "a.md", content: "right" },
      { path: "b.md", content: "third" },
      { path: "c.md", content: "left" },
    ]);
    const ids = expectReplicas(
      [await observeNative(native), await observePlugin(reader)],
      files,
      cursor,
    );
    expect(ids.get("a.md")).toBe(originals.get("b.md"));
    expect(ids.get("b.md")).toBe(originals.get("c.md"));
    expect(ids.get("c.md")).toBe(originals.get("a.md"));
  });

  const name = "independent-offline-restarts";
  it(`shared sync / ${name}`, async () => {
    const scenario = sharedScenarios.find((test) => test.name === name);
    if (!scenario) throw new Error(`Missing shared scenario ${name}`);
    const { plugin, before, originals, freshPeer, baseUrl, bearer, remote } =
      await setupPluginVault(scenario.initial);
    expect(scenario.devices).toEqual(["a", "b"]);
    expect(scenario.sync).toBe("together");
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    expect(await native.pull()).toBe(before);
    expect(
      expectReplicas([await observeNative(native)], fixtureFiles(scenario.initial), before),
    ).toEqual(originals);
    plugin.disconnect();
    const obsidian = await pluginDevice(plugin);
    await executeActions(
      scenario,
      new Map([
        ["a", nativeDevice(native, scenario.initial, before)],
        ["b", obsidian],
      ]),
    );
    expect(obsidian.current).not.toBe(plugin);
    const [synced] = await Promise.all([native.sync(), obsidian.reconnect()]);
    expect(synced.metrics.stageTimings.http.calls).toBeGreaterThan(0);
    const cursor = before + scenario.changes;
    await catchUp(native, { known: before, target: cursor });
    await obsidian.current.waitForSync(cursor);
    const expected = fixtureFiles(scenario.expected);
    const ids = expectReplicas(
      [await observeNative(native), await observePlugin(obsidian.current)],
      expected,
      cursor,
    );
    expectIdentities(scenario, originals, ids);

    await verifyPluginRecovery([obsidian.current], freshPeer, scenario, cursor, ids);
    expect((await quiet(native, "sync", cursor)).ids).toEqual(Object.fromEntries(ids));
    expect(expectReplicas([await observeNative(native)], expected, cursor)).toEqual(ids);
    recordPass("native-plugin", name);
  });
});
