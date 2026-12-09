import type { VaultPathPolicyRules } from "../rules/types";
import { isolatedHost } from "./operations";
import { wasmRuntime } from "../wasm";

// Evaluate paths through the same cached Rust selection that SyncRuntime uses.
// Rules are serialized on every call, so tests may mutate them between checks.
export function pathRules(rules: VaultPathPolicyRules) {
  const ops = wasmRuntime().SyncRuntime.isolated({ ...isolatedHost, rules: () => JSON.stringify(rules) });
  return {
    includes: (path: string) => ops.shouldSyncPath(path),
    excludedByDevice: (path: string) => ops.excludedByDevice(path),
    acceptRemote: (path: string, deleted = false) => ops.acceptRemote(path, deleted),
    preferRemote: (path: string) => ops.preferRemote(path),
  };
}
