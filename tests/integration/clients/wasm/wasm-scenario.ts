import { expect } from "bun:test";
import type { Device } from "../../../harness/device";
import type { SyncWorld } from "../../../harness/world";
import type { Scenario } from "../../../contracts/typescript/schema";
import {
  executeActions,
  expectIdentities,
  fileBytes,
  type TestDevice,
} from "../../../contracts/typescript/runner";

function files(entries: Scenario["initial"]) {
  return Object.fromEntries(entries.map((file) => [file.path, fileBytes(file.content)]));
}

function wasmDevice(world: SyncWorld, device: Device): TestDevice {
  let peer = device;
  let unconfirmed = false;
  const syncOnce = () => peer.runtime.syncOnce(undefined);
  const reopen = async () => {
    peer = await world.reopen(peer);
  };
  async function rename(from: string, to: string, observed: boolean) {
    if (await peer.vault.exists(to)) throw new Error(`Occupied destination: ${to}`);
    await (observed ? peer : peer.vault).rename(from, to);
  }
  async function remove(path: string, observed: boolean) {
    if (!(await peer.vault.exists(path))) throw new Error(`Missing removal source: ${path}`);
    await (observed ? peer : peer.vault).remove(path);
  }
  return {
    async write(path, bytes) {
      try {
        await peer.write(path, bytes);
      } catch (error) {
        // A lost receipt can block the next event. Require the new bytes
        // on disk before resuming the original request.
        if (
          !unconfirmed ||
          !(
            error instanceof Error &&
            "unresolvedEdit" in error &&
            error.unresolvedEdit === "revision"
          )
        )
          throw error;
        expect(Buffer.from(await peer.vault.readBytes(path))).toEqual(Buffer.from(bytes));
      }
    },
    writeUnnoticed: (path, bytes) => peer.vault.writeBinary(path, bytes),
    rename: (from, to) => rename(from, to, true),
    remove: (path) => remove(path, true),
    reopen,
    async manualSync() {
      await peer.runtime.syncFiles();
    },
    transfers: {
      async publish() {
        expect((await syncOnce()).complete).toBe(true);
      },
      async duringCommit(save) {
        const result = await peer.network.controls.during("commit", syncOnce, save);
        expect(result.complete).toBe(true);
      },
      async duringTransfer(transfer, edit) {
        const result = await peer.network.controls.during(transfer, syncOnce, () =>
          edit({
            rename: (from, to) => rename(from, to, false),
            remove: (path) => remove(path, false),
          }),
        );
        if (transfer === "upload") {
          // The edit removed the source during verification. The one-shot
          // sync must report the deferred read even if it published the edit.
          expect(result.complete).toBe(false);
          expect(peer.diagnostics.getSnapshot().text).toMatch(
            /file_snapshot_changed .*stage="verify" check="missing"/,
          );
          expect(peer.errors).toEqual([]);
        } else {
          expect(result.complete).toBe(true);
        }
        await peer.runtime.reconcileOnce();
      },
      async reopenDuringTransfer(transfer) {
        const snapshot = async () => ({
          files: await peer.snapshot(),
          cursor: await peer.store.getCursor(),
        });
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
        unconfirmed = true;
      },
    },
  };
}

export async function runScenario(world: SyncWorld, scenario: Scenario) {
  const participant = await world.participants(scenario.devices);
  const initial = await world.seed(files(scenario.initial), {
    connected: scenario.sync === "automatic",
  });
  const before = await world.a.store.getCursor();
  await executeActions(
    scenario,
    new Map(scenario.devices.map((name) => [name, wasmDevice(world, participant(name))])),
  );
  const { sync } = scenario;
  if (sync === "automatic") await world.waitForAutomaticSync(before + scenario.changes);
  else if (sync === "together") await world.converge();
  else await world.syncInOrder(...sync.map(participant));
  const ids = await world.expectFiles(files(scenario.expected), before + scenario.changes);
  expectIdentities(scenario, initial, ids);
  await world.join();
  await world.resyncAndExpectStable();
}
