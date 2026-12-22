import { expect } from "bun:test";
import { z } from "zod";
import cases from "../../simulation/runner/scenarios.json";
import type { SyncWorld } from "./world";

const device = z.enum(["a", "b"]);
const path = z.string().min(1);
const content = z.union([z.string(), z.array(z.int().min(0).max(255))]);
const file = z.strictObject({ path, content });
const action = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("write"), device, path, content }),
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
  initial: z.array(file),
  actions: z.array(action).nonempty(),
  sync: z.enum(["a-first", "b-first", "together", "automatic"]),
  changes: z.uint32(),
  expected: z.array(file.extend({ from: path.nullish() })),
});
type Scenario = z.infer<typeof schema>;
type Action = z.infer<typeof action>;

// Rust advances virtual time through each debounce. Wasm can coalesce rapid
// edits, so a single visible save gives both hosts an unambiguous cursor delta.
function validActions(sync: Scenario["sync"], actions: Action[]) {
  if (sync !== "automatic") {
    return actions.every(({ op }) => op !== "writeUnnoticed" && op !== "manualSync");
  }
  const [save, recovery] = actions;
  if (actions.length === 1) return save.op === "write" || save.op === "writeUnnoticed";
  return actions.length === 2 && save.op === "writeUnnoticed"
    && recovery.op === "manualSync" && save.device === recovery.device;
}

export function parseScenarios(input: unknown) {
  const scenarios = z.array(schema).nonempty().parse(input);
  const names = new Set<string>();
  for (const { name, initial, expected, actions, sync } of scenarios) {
    if (names.has(name)) throw new Error(`Duplicate scenario name: ${name}`);
    names.add(name);
    if (!validActions(sync, actions)) throw new Error(`${name}: invalid actions for ${sync}`);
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

export const sharedScenarios = parseScenarios(cases);

function contents(value: z.infer<typeof content>) {
  return typeof value === "string" ? value : Uint8Array.from(value);
}

function files(entries: Scenario["initial"]) {
  return Object.fromEntries(entries.map(file => [file.path, contents(file.content)]));
}

async function apply(world: SyncWorld, action: Action, unconfirmed: Set<Action["device"]>) {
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
  const initial = await world.seed(files(scenario.initial), { connected: scenario.sync === "automatic" });
  const before = await world.a.store.getCursor();
  const unconfirmed = new Set<Action["device"]>();
  for (const [index, action] of scenario.actions.entries()) {
    try {
      await apply(world, action, unconfirmed);
    } catch (cause) {
      throw new Error(`${scenario.name}: action ${index + 1} (${action.device} ${action.op}) failed`, { cause });
    }
  }
  switch (scenario.sync) {
    case "a-first": await world.syncInOrder(world.a, world.b); break;
    case "b-first": await world.syncInOrder(world.b, world.a); break;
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
