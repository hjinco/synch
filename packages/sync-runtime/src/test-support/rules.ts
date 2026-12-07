import type { VaultPathPolicyRules } from "../rules/types";
import { lazyOperations } from "../wasm/runtime";

// Evaluate paths through the same cached Rust selection that SyncRuntime uses.
// Rules are serialized on every call, so tests may mutate them between checks.
export function pathRules(rules: VaultPathPolicyRules) {
  const ops = lazyOperations();
  const json = () => JSON.stringify(rules);
  return {
    includes: (path: string) => ops().includes(path, json()),
    excludedByDevice: (path: string) => ops().excludedByDevice(path, json()),
    acceptRemote: (path: string, deleted = false) => ops().acceptRemote(path, json(), deleted),
    preferRemote: (path: string) => ops().preferRemote(path, json()),
  };
}
