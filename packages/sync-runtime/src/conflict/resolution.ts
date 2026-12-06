import type { ConflictAction, ConflictInput } from "./types";
import { runPlan } from "../wasm/runtime";
import { choice } from "../wasm/values";

export function planConflict(input: ConflictInput): ConflictAction {
  return choice(runPlan("planConflict", input), "verify-file", "accept", "merge", "copy", "discard");
}
