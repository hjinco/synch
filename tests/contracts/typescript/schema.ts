import { z } from "zod";
import contract from "../schema/scenario-contract.json";

export const device = z.string().min(1);
export const transfer = z.enum(["upload", "download"]);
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
  z.strictObject({ op: z.literal("publish"), device }),
  z.strictObject({ op: z.literal("renameDuringTransfer"), device, transfer, from: path, to: path }),
  z.strictObject({ op: z.literal("deleteDuringTransfer"), device, transfer, path }),
  z.strictObject({ op: z.literal("reopenDuringTransfer"), device, transfer }),
  z.strictObject({ op: z.literal("loseCommitReply"), device }),
]);
const schema = z
  .strictObject({
    name: z.string().refine((name) => !!name.trim() && name !== "all"),
    legacy: z.boolean().default(false),
    devices: z
      .union([
        z
          .int()
          .min(2)
          .max(contract.shorthand.length)
          .transform((n) => contract.shorthand.slice(0, n).split("")),
        z.array(device).min(2),
      ])
      .default(["a", "b"]),
    initial: z.array(file),
    actions: z.array(action).nonempty(),
    sync: z.union([z.enum(["a-first", "b-first", "together", "automatic"]), z.array(device)]),
    changes: z.uint32(),
    expected: z.array(file.extend({ from: path.nullish() })),
  })
  .transform((scenario) => {
    const { sync, devices } = scenario;
    if (sync !== "a-first" && sync !== "b-first") return { ...scenario, sync };
    const first = contract.first[sync];
    return { ...scenario, sync: [first, ...devices.filter((id) => id !== first)] };
  });
export type Transfer = z.infer<typeof transfer>;
export type Scenario = z.infer<typeof schema>;
export type Action = z.infer<typeof action>;

// Rust advances virtual time through each debounce. Wasm can coalesce rapid
// edits, so a single visible save gives both hosts an unambiguous cursor delta.
function validActions({ sync, actions, devices }: Scenario) {
  const active = new Set(devices);
  if (!actions.every((action) => active.has(action.device))) return false;
  if (sync === "automatic") {
    return contract.automatic.some(
      (sequence) =>
        sequence.length === actions.length &&
        sequence.every((op, i) => actions[i].op === op && actions[i].device === actions[0].device),
    );
  }
  return actions.every((action) => {
    if (
      action.op === "writeDuringCommit" &&
      (action.sender === action.device || !active.has(action.sender))
    )
      return false;
    return (
      contract.offline.includes(action.op) ||
      (sync === "together" && contract.togetherOnly.includes(action.op))
    );
  });
}

export function parseScenarios(input: unknown) {
  const scenarios = z.array(schema).nonempty().parse(input);
  const names = new Set<string>();
  for (const scenario of scenarios) {
    const { name, initial, expected, sync } = scenario;
    if (names.has(name)) throw new Error(`Duplicate scenario name: ${name}`);
    names.add(name);
    const ids = new Set(scenario.devices);
    if (ids.size !== scenario.devices.length || scenario.devices.some((id) => !id.trim())) {
      throw new Error(name + ": blank or duplicate device");
    }
    if (Array.isArray(sync) && (sync.length !== ids.size || sync.some((id) => !ids.delete(id)))) {
      throw new Error(name + ": sync order must include every device exactly once");
    }
    if (!validActions(scenario)) throw new Error(`${name}: invalid actions for ${String(sync)}`);
    const originals = new Set(initial.map((f) => f.path));
    if (
      originals.size !== initial.length ||
      new Set(expected.map((f) => f.path)).size !== expected.length
    ) {
      throw new Error(`${name}: duplicate path`);
    }
    for (const { from } of expected) {
      if (from != null && !originals.delete(from))
        throw new Error(`${name}: unknown or reused original: ${from}`);
    }
  }
  return scenarios;
}
