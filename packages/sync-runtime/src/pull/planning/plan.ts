import type { PullInput, PullAction } from "./types";
import { runPlan } from "../../wasm/runtime";
import { choice, index, list, record } from "../../wasm/values";

export function planPull(input: PullInput): PullAction[] {
  return list(runPlan("planPull", input), input.entries.length).map(value => {
    const action = record(value);
    return {
      decision: choice(action.decision, "apply", "defer", "supersede", "conflict"),
      ifReserved: choice(action.ifReserved, "supersede", "conflict"),
    };
  });
}

// Indices refer to the runtime's prepared entries, which may hold file handles.
export function groupPullByResources(keys: readonly (readonly string[])[]): number[][] {
  return list(runPlan("groupPullByResources", keys)).map(group =>
    list(group).map(value => index(value, keys.length)),
  );
}
