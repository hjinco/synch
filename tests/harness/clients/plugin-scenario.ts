import { createVault, openVault } from "@synch/sync-testkit/account";
import { suiteAccount } from "../server";
import { expect } from "bun:test";
import { fileBytes, fixtureFiles, sharedScenarios } from "../scenarios";
import { expectReplicas } from "../observations";
import { pluginPeer } from "./plugin-peer";
import { observePlugin } from "./plugin-device";

const account = suiteAccount();

type PluginPeer = Awaited<ReturnType<typeof pluginPeer>>;
type Scenario = typeof sharedScenarios[number];

type Session = Omit<PluginPeer, "restart">;

export async function expectPluginFiles(peer: Session, files: Scenario["initial"], cursor: number) {
  return expectReplicas([await observePlugin(peer)], fixtureFiles(files), cursor);
}

/** These are active checks. Run them only after the original devices have
 * converged and passed the independent file and identity assertions. */
export async function verifyPluginRecovery(
  peers: Session[], freshPeer: () => Promise<PluginPeer>, scenario: Scenario, cursor: number, ids: Map<string, string>,
) {
  const writes = (peer: Session) => ({ uploads: peer.network.uploads.length, commits: peer.network.commitSizes.length });
  const before = [...peers.map(writes), { uploads: 0, commits: 0 }];
  const fresh = await freshPeer();
  const all = [...peers, fresh];
  async function check() {
    await Promise.all(all.map(peer => peer.waitForSync(cursor)));
    const observations = await Promise.all(all.map(observePlugin));
    expect(expectReplicas(observations, fixtureFiles(scenario.expected), cursor)).toEqual(ids);
    expect(all.map(writes)).toEqual(before);
  }
  await fresh.connect();
  await check();
  await Promise.all(all.map(peer => peer.sync()));
  await check();
}

export async function setupPluginScenario(name: string) {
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
