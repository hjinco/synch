import { describe, expect, it } from "bun:test";
import { recordPass } from "../../harness/coverage";
import { executeActions, expectIdentities, fixtureFiles } from "../../harness/scenarios";
import { expectReplicas } from "../../harness/observations";
import { observePlugin, pluginDevice } from "../../harness/clients/plugin-device";
import { cli } from "../../harness/clients/cli";
import { catchUp, nativeDevice, observeNative, quiet } from "../../harness/clients/native-device";
import { setupPluginScenario, verifyPluginRecovery } from "../../harness/clients/plugin-scenario";

describe("native + plugin", () => {
  const name = "independent-offline-restarts";
  it(`shared sync / ${name}`, async () => {
    const { scenario, plugin, before, originals, freshPeer, baseUrl, bearer, remote } = await setupPluginScenario(name);
    expect(scenario.devices).toEqual(["a", "b"]);
    expect(scenario.sync).toBe("together");
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    expect(await native.pull()).toBe(before);
    expect(expectReplicas([await observeNative(native)], fixtureFiles(scenario.initial), before)).toEqual(originals);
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
    await catchUp(native, { known: before, target: cursor });
    await obsidian.current.waitForSync(cursor);
    const expected = fixtureFiles(scenario.expected);
    const ids = expectReplicas([await observeNative(native), await observePlugin(obsidian.current)], expected, cursor);
    expectIdentities(scenario, originals, ids);

    await verifyPluginRecovery([obsidian.current], freshPeer, scenario, cursor, ids);
    expect((await quiet(native, "sync", cursor)).ids).toEqual(Object.fromEntries(ids));
    expect(expectReplicas([await observeNative(native)], expected, cursor)).toEqual(ids);
    recordPass("native-plugin", name);
  });
});
