import { expect } from "bun:test";
import { z } from "zod";
import contract from "../../simulation/runner/scenario-contract.json";
import cases from "../../simulation/runner/scenarios.json";
import type { SyncWorld } from "./world";

const device = z.enum(["a", "b", "c"]);
const path = z.string().min(1);
const content = z.union([z.string(), z.array(z.int().min(0).max(255))]);
const file = z.strictObject({ path, content });
const action = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("write"), device, path, content }),
  z.strictObject({ op: z.literal("writeDuringCommit"), device, sender: device, path, content }),
  z.strictObject({ op: z.literal("writeUnnoticed"), device, path, content }),
  z.strictObject({ op: z.literal("manualSync"), device }),
  z.strictObject({ op: z.literal("rename"), device, from: path, to: path }),
  z.strictObject({ op: z.literal("delete"), device, path }),
  z.strictObject({ op: z.literal("reopen"), device }),
  z.strictObject({ op: z.literal("loseCommitReply"), device }),
]);
const schema = z.strictObject({
  name: z.string().refine(name => !!name.trim() && name !== "all"),
  legacy: z.boolean().default(false),
  devices: z.union([z.literal(2), z.literal(3)]).default(2),
  initial: z.array(file),
  actions: z.array(action).nonempty(),
  sync: z.enum(["a-first", "b-first", "together", "automatic"]),
  changes: z.uint32(),
  expected: z.array(file.extend({ from: path.nullish() })),
});
export type Scenario = z.infer<typeof schema>;
type Action = z.infer<typeof action>;

// Rust advances virtual time through each debounce. Wasm can coalesce rapid
// edits, so a single visible save gives both hosts an unambiguous cursor delta.
function validActions({ sync, actions, devices }: Scenario) {
  if (!contract.modes[sync].counts.includes(devices)) return false;
  const active = contract.devices.slice(0, devices);
  if (!actions.every(action => active.includes(action.device))) return false;
  if (sync === "automatic") {
    return contract.automatic.some(sequence => sequence.length === actions.length &&
      sequence.every((op, i) => actions[i].op === op && actions[i].device === actions[0].device));
  }
  return actions.every(action => {
    if (action.op === "writeDuringCommit" &&
      (action.sender === action.device || !active.includes(action.sender))) return false;
    return contract.offline.includes(action.op) || (sync === "together" && contract.togetherOnly.includes(action.op));
  });
}

export function parseScenarios(input: unknown) {
  const scenarios = z.array(schema).nonempty().parse(input);
  const names = new Set<string>();
  for (const scenario of scenarios) {
    const { name, initial, expected, sync } = scenario;
    if (names.has(name)) throw new Error(`Duplicate scenario name: ${name}`);
    names.add(name);
    if (!validActions(scenario)) throw new Error(`${name}: invalid actions for ${sync}`);
    const originals = new Set(initial.map(f => f.path));
    if (originals.size !== initial.length || new Set(expected.map(f => f.path)).size !== expected.length) {
      throw new Error(`${name}: duplicate path`);
    }
    for (const { from } of expected) {
      if (from != null && !originals.delete(from)) throw new Error(`${name}: unknown or reused original: ${from}`);
    }
  }
  return scenarios;
}

export function syncOrder(mode: "a-first" | "b-first") {
  return z.tuple([z.enum(["a", "b"]), z.enum(["a", "b"])]).parse(contract.modes[mode].order);
}

export const sharedScenarios = parseScenarios(cases);

function contents(value: z.infer<typeof content>) {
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

async function apply(world: SyncWorld, action: LocalAction, unconfirmed: Set<Action["device"]>) {
  const peer = world[action.device];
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
  }
}

export async function runScenario(world: SyncWorld, scenario: Scenario) {
  if (scenario.devices === 3) await world.addThird();
  const initial = await world.seed(files(scenario.initial), { connected: scenario.sync === "automatic" });
  const before = await world.a.store.getCursor();
  const unconfirmed = new Set<Action["device"]>();
  await executeActions(scenario, action => apply(world, action, unconfirmed), async (sender, save) => {
    const peer = world[sender];
    const result = await peer.network.controls.during("commit", () => peer.runtime.syncOnce(undefined), save);
    expect(result.complete).toBe(true);
  });
  switch (scenario.sync) {
    case "a-first":
    case "b-first": {
      const [first, second] = syncOrder(scenario.sync);
      await world.syncInOrder(world[first], world[second]);
      break;
    }
    case "automatic": await world.waitForAutomaticSync(before + scenario.changes); break;
    case "together": await world.converge(); break;
  }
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
