import { z } from "zod";
import contract from "../../simulation/runner/scenario-contract.json";

export const device = z.enum(["a", "b", "c"]);
export const path = z.string().min(1);
export const content = z.union([z.string(), z.array(z.int().min(0).max(255))]);
const file = z.strictObject({ path, content });
export const action = z.discriminatedUnion("op", [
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
export type Action = z.infer<typeof action>;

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
