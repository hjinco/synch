import { expect } from "bun:test";
import type { Device } from "../../../harness/device";
import type { SyncWorld } from "../../../harness/world";
import type { Scenario } from "../../../contracts/typescript/schema";
import { executeActions, expectScenario, fileBytes, type TestDevice } from "../../../contracts/typescript/runner";

function files(entries: Scenario["initial"]) {
  return Object.fromEntries(entries.map(file => [file.path, fileBytes(file.content)]));
}

function wasmDevice(world: SyncWorld, device: Device): TestDevice {
  let peer = device;
  const syncOnce = () => peer.runtime.syncOnce(undefined);
  const reopen = async () => { peer = await world.reopen(peer); };
  async function rename(from: string, to: string, observed: boolean) {
    if (await peer.vault.exists(to)) throw new Error(`Occupied destination: ${to}`);
    await (observed ? peer : peer.vault).rename(from, to);
  }
  async function remove(path: string, observed: boolean) {
    if (!await peer.vault.exists(path)) throw new Error(`Missing removal source: ${path}`);
    await (observed ? peer : peer.vault).remove(path);
  }
  return {
    write: (path, bytes) => peer.write(path, bytes),
    writeUnnoticed: (path, bytes) => peer.vault.writeBinary(path, bytes),
    rename: (from, to) => rename(from, to, true),
    remove: path => remove(path, true),
    reopen,
    async manualSync() { await peer.runtime.syncNow(); },
    transfers: {
      async publish() { expect((await syncOnce()).complete).toBe(true); },
      async duringCommit(save) {
        const result = await peer.network.controls.during("commit", syncOnce, save);
        expect(result.complete).toBe(true);
      },
      async duringTransfer(transfer, edit) {
        const result = await peer.network.controls.during(transfer, syncOnce, () => edit({
          rename: (from, to) => rename(from, to, false),
          remove: path => remove(path, false),
        }));
        // This disk-only edit deliberately sends no event. The current
        // upload finishes, then the scan queues the move or deletion.
        expect(result.complete).toBe(true);
        expect(peer.errors).toEqual([]);
        await peer.runtime.reconcileOnce();
        if (transfer === "upload") expect(await peer.runtime.hasPendingMutations()).toBe(true);
      },
      async reopenDuringTransfer(transfer) {
        const snapshot = async () => ({ files: await peer.snapshot(), cursor: await peer.store.getCursor() });
        let before: Awaited<ReturnType<typeof snapshot>> | undefined;
        const result = await peer.network.controls.during(transfer, syncOnce, async () => {
          before = await snapshot();
          peer.network.close();
        });
        expect(result.complete).toBe(false);
        if (!before) throw new Error("Missing paused transfer snapshot");
        await reopen();
        expect(await snapshot()).toEqual(before);
      },
      async loseCommitReply() {
        const { result, lost } = await peer.network.controls.loseCommitReply(syncOnce);
        expect(lost).toBeGreaterThan(0);
        expect(result.complete).toBe(false);
        await reopen();
      },
    },
  };
}

export async function runScenario(world: SyncWorld, scenario: Scenario) {
  const participant = await world.participants(scenario.devices);
  const initial = await world.seed(files(scenario.initial), { connected: scenario.sync === "automatic" });
  const before = await world.a.store.getCursor();
  await executeActions(scenario, new Map(scenario.devices.map(name => [name, wasmDevice(world, participant(name))])));
  const { sync } = scenario;
  if (sync === "automatic") await world.waitForAutomaticSync(before + scenario.changes);
  else if (sync === "together") await world.converge();
  else await world.syncInOrder(...sync.map(participant));
  expectScenario(scenario, await world.observe(), initial, before + scenario.changes);
  await world.join();
  await world.resyncAndExpectStable();
}
