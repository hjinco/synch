import { wasmRuntime } from "../wasm/runtime";
import { choice } from "../wasm/values";
import type { SyncConflictPolicy } from "./types";

export function normalizeSyncConflictPolicy(value: unknown): SyncConflictPolicy {
  const policy = wasmRuntime().normalizeConflictPolicy(typeof value === "string" ? value : "");
  return choice(policy, "conflict-copy", "prefer-remote");
}
