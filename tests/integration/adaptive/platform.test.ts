import { createVault, openVault, signUpSession } from "@synch/sync-testkit/account";
import { startServer } from "@synch/sync-testkit/server";
import { describe, expect, it, onTestFinished } from "bun:test";
import { vaultSaveEvents } from "../../../apps/obsidian-plugin/src/test-support/vault-save-events";
import { recordPass } from "../../harness/coverage";
import { expectIdentities, sharedScenarios } from "../../harness/scenarios";
import { waitForAutomaticSync } from "../../harness/world";
import { cli } from "./cli";
import { offlinePeer } from "./offline-peer";

type PluginPeer = Awaited<ReturnType<typeof offlinePeer>>;
type Scenario = typeof sharedScenarios[number];

function text(content: string | number[]) {
  if (typeof content !== "string") throw new Error("Expected a text file in the platform sample");
  return content;
}

// Read the physical files. A download can finish before the simulated Obsidian index updates.
async function expectPluginFiles(peer: Omit<PluginPeer, "restart">, files: Scenario["initial"], cursor: number) {
  const { files: paths } = await peer.vault.plugin.app.vault.adapter.list("");
  expect(paths.sort()).toEqual(files.map(file => file.path).sort());
  expect(await peer.store.getCursor()).toBe(cursor);
  expect(await peer.runtime.hasPendingMutations()).toBe(false);
  expect(peer.device.errors).toEqual([]);
  const ids = new Map<string, string>();
  for (const { path, content } of files) {
    expect(await peer.adapter.readBytes(path), path).toEqual(new TextEncoder().encode(text(content)));
    const id = await peer.runtime.getEntryIdForPath(path);
    if (!id) throw new Error(`Missing identity for ${path}`);
    ids.set(path, id);
  }
  expect(new Set(ids.values()).size).toBe(ids.size);
  return ids;
}

async function setup(name: string) {
  const scenario = sharedScenarios.find(test => test.name === name);
  if (!scenario) throw new Error(`Missing shared scenario ${name}`);
  const server = await startServer("self-host");
  onTestFinished(() => server.close());
  const { baseUrl } = server;
  const { cookie, bearer } = await signUpSession(baseUrl);
  if (!bearer) throw new Error("Missing local test session");
  const remote = await createVault(baseUrl, cookie);
  const plugin = await offlinePeer(baseUrl, cookie, true, remote);
  const events = await vaultSaveEvents(plugin.vault, plugin.device.changeSourceContext);
  onTestFinished(() => events.close());
  for (const { path, content } of scenario.initial) await events.save(path, text(content));
  await expect.poll(() => plugin.store.listDirtyEntries()).toHaveLength(scenario.initial.length);
  await plugin.sync();
  const before = await plugin.store.getCursor();
  const originals = await expectPluginFiles(plugin, scenario.initial, before);
  const freshPeer = async () => offlinePeer(baseUrl, cookie, true, await openVault(baseUrl, cookie, remote.id));
  return { scenario, plugin, events, before, originals, freshPeer, baseUrl, bearer, remote };
}

describe("plugin", () => {
  for (const name of ["automatic-save", "four-automatic-replicas"]) {
    it(`shared sync / ${name}`, async () => {
      const { scenario, plugin, events, before, originals, freshPeer } = await setup(name);
      expect(scenario.sync).toBe("automatic");
      const [save] = scenario.actions;
      if (scenario.actions.length !== 1 || save.op !== "write") throw new Error("Expected one observed save");
      // Setup installs the real change handler on the writing plugin.
      const replicas: PluginPeer[] = [];
      for (const id of scenario.devices) replicas.push(id === save.device ? plugin : await freshPeer());
      const devices = replicas.map(peer => peer.device);
      await Promise.all(devices.map(device => device.connect()));
      await waitForAutomaticSync(devices, before);
      for (const peer of replicas) expect(await expectPluginFiles(peer, scenario.initial, before)).toEqual(originals);
      await events.save(save.path, text(save.content));
      const cursor = before + scenario.changes;
      await waitForAutomaticSync(devices, cursor);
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
    const { scenario, plugin, events, before, originals, freshPeer, baseUrl, bearer, remote } = await setup(name);
    // The mixed sample assigns one CLI and one plugin to these specific roles.
    expect(scenario.devices).toEqual(["a", "b"]);
    expect(scenario.sync).toBe("together");
    const native = await cli(baseUrl, bearer, remote.id);
    expect(await native.pull()).toBe(before);
    await plugin.disconnect();

    let reopened: Awaited<ReturnType<typeof plugin.restart>> | undefined;
    for (const action of scenario.actions) {
      if ("path" in action && /[/\\]|^\.\.?$/.test(action.path)) throw new Error("Expected a file at the vault root");
      if (action.device === "a" && action.op === "delete") {
        await native.remove(action.path);
      } else if (action.op === "write") {
        if (action.device === "a") await native.write(action.path, text(action.content));
        else await events.save(action.path, text(action.content));
      } else if (action.device === "a" && action.op === "reopen") {
        // Each CLI invocation opens the same on-disk vault in a fresh process.
        expect(await native.offlineScan()).toMatchObject({ pending: true, uploads: 0, commits: 0, cursor: before });
      } else if (action.device === "b" && action.op === "reopen") {
        // A scan on restart must not mask a dropped Obsidian event.
        await expect.poll(() => plugin.runtime.hasPendingMutations()).toBe(true);
        await plugin.expectOffline();
        events.close();
        reopened = await plugin.restart();
        expect(await reopened.runtime.hasPendingMutations()).toBe(true);
      } else {
        throw new Error(`Unsupported action on ${action.device}: ${action.op}`);
      }
    }
    if (!reopened) throw new Error("Expected a plugin restart");
    await Promise.all([native.sync(), reopened.sync()]);
    const cursor = before + scenario.changes;
    expect(await native.pull()).toBe(cursor);
    await reopened.runtime.pullOnlyOnce();
    expect(await native.listRootFiles()).toEqual(scenario.expected.map(file => file.path).sort());
    for (const { path, content } of scenario.expected) expect(await native.text(path), path).toBe(text(content));
    const ids = await expectPluginFiles({ ...reopened, vault: plugin.vault }, scenario.expected, cursor);
    expectIdentities(scenario, originals, ids);

    const fresh = await freshPeer();
    await fresh.runtime.pullOnlyOnce();
    expect(await expectPluginFiles(fresh, scenario.expected, cursor)).toEqual(ids);
    expect(fresh.network.uploads).toHaveLength(0);
    expect(fresh.network.commitSizes).toHaveLength(0);
    recordPass("native-plugin", name);
  });
});
