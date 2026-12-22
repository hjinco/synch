import { expect } from "bun:test";
import cases from "../../simulation/runner/scenarios.json";
import { parseScenarios, type Action, type Scenario } from "./scenario-schema";
import type { Device } from "./device";
import type { SyncWorld } from "./world";

export const sharedScenarios = parseScenarios(cases);

function contents(value: Scenario["initial"][number]["content"]) {
  return typeof value === "string" ? value : Uint8Array.from(value);
}

function files(entries: Scenario["initial"]) {
  return Object.fromEntries(entries.map(file => [file.path, contents(file.content)]));
}

type LocalAction = Exclude<Action, { op: "writeDuringCommit" }>;

export async function executeActions(
  scenario: Scenario,
  apply: (action: LocalAction) => Promise<void>,
  duringCommit: (sender: Action["device"], save: () => Promise<void>) => Promise<void>,
) {
  for (const [index, action] of scenario.actions.entries()) {
    try {
      if (action.op === "writeDuringCommit") {
        const { device, path, content } = action;
        await duringCommit(action.sender, () => apply({ op: "write", device, path, content }));
      } else await apply(action);
    } catch (cause) {
      throw new Error(`${scenario.name}: action ${index + 1} (${action.device} ${action.op}) failed`, { cause });
    }
  }
}

async function apply(world: SyncWorld, peer: Device, action: LocalAction, unconfirmed: Set<string>) {
  switch (action.op) {
    case "write": {
      const bytes = contents(action.content);
      try {
        await peer.write(action.path, bytes);
      } catch (error) {
        // The watcher must keep the first request intact until its receipt
        // arrives. Require the new bytes on disk before resuming sync.
        if (!unconfirmed.has(action.device) ||
          !(error instanceof Error && "unresolvedEdit" in error && error.unresolvedEdit === "revision")) throw error;
        expect(Buffer.from(await peer.vault.readBytes(action.path))).toEqual(Buffer.from(bytes));
      }
      break;
    }
    case "writeUnnoticed": {
      const value = contents(action.content);
      await peer.vault.writeBinary(action.path, typeof value === "string" ? new TextEncoder().encode(value) : value);
      break;
    }
    case "publish":
      expect((await peer.runtime.syncOnce(undefined)).complete).toBe(true);
      break;
    case "renameDuringTransfer":
    case "deleteDuringTransfer":
    case "reopenDuringTransfer": {
      const restart = action.op === "reopenDuringTransfer";
      let before: { files: Awaited<ReturnType<Device["snapshot"]>>; cursor: number } | undefined;
      const result = await peer.network.controls.during(action.transfer, () => peer.runtime.syncOnce(undefined), async () => {
        if (action.op === "renameDuringTransfer") {
          if (await peer.vault.exists(action.to)) throw new Error(`Occupied destination: ${action.to}`);
          await peer.vault.rename(action.from, action.to);
        } else if (action.op === "deleteDuringTransfer") {
          if (!await peer.vault.exists(action.path)) throw new Error(`Missing removal source: ${action.path}`);
          await peer.vault.remove(action.path);
        } else {
          before = { files: await peer.snapshot(), cursor: await peer.store.getCursor() };
          peer.network.close();
        }
      });
      expect(result.complete).toBe(!restart);
      if (restart) {
        if (!before) throw new Error("Missing paused transfer snapshot");
        const reopened = await world.reopen(peer);
        expect({ files: await reopened.snapshot(), cursor: await reopened.store.getCursor() }).toEqual(before);
      } else await peer.runtime.reconcileOnce();
      break;
    }
    case "manualSync":
      // The app's manual command scans the vault before transferring. The
      // harness's sync() only drains work already known to the scheduler.
      await peer.runtime.syncFiles();
      break;
    case "rename":
      if (await peer.vault.exists(action.to)) throw new Error(`Occupied destination: ${action.to}`);
      await peer.rename(action.from, action.to);
      break;
    case "delete":
      if (!await peer.vault.exists(action.path)) throw new Error(`Missing removal source: ${action.path}`);
      await peer.remove(action.path);
      break;
    case "reopen":
      await world.reopen(peer);
      break;
    case "loseCommitReply": {
      const { result, lost } = await peer.network.controls.loseCommitReply(() => peer.runtime.syncOnce(undefined));
      // A single commit reply may acknowledge several saves.
      expect(lost).toBeGreaterThan(0);
      expect(result.complete).toBe(false);
      await world.reopen(peer);
      unconfirmed.add(action.device);
      break;
    }
    default: throw new Error("Unhandled action: " + JSON.stringify(action satisfies never));
  }
}

export async function runScenario(world: SyncWorld, scenario: Scenario) {
  const participant = await world.participants(scenario.devices);
  const initial = await world.seed(files(scenario.initial), { connected: scenario.sync === "automatic" });
  const before = await world.a.store.getCursor();
  const unconfirmed = new Set<Action["device"]>();
  await executeActions(scenario, action => apply(world, participant(action.device), action, unconfirmed), async (sender, save) => {
    const peer = participant(sender);
    const result = await peer.network.controls.during("commit", () => peer.runtime.syncOnce(undefined), save);
    expect(result.complete).toBe(true);
  });
  const { sync } = scenario;
  if (sync === "automatic") await world.waitForAutomaticSync(before + scenario.changes);
  else if (sync === "together") await world.converge();
  else await world.syncInOrder(...sync.map(participant));
  const ids = await world.expectFiles(files(scenario.expected));
  expectIdentities(scenario, initial, ids);
  expect(await world.b.store.getCursor()).toBe(before + scenario.changes);
  await world.join();
  await world.resyncAndExpectStable();
}

export function expectIdentities(
  scenario: Scenario, initial: ReadonlyMap<string, string>, ids: ReadonlyMap<string, string>,
) {
  const originals = new Set(initial.values());
  for (const { path, from } of scenario.expected) {
    const id = ids.get(path);
    if (!id) throw new Error(`Missing identity for ${path}`);
    if (from != null) {
      if (id !== initial.get(from)) throw new Error(`${path} did not retain the identity of ${from}`);
    } else if (originals.has(id)) {
      throw new Error(`${path} reused an original identity`);
    }
  }
}
