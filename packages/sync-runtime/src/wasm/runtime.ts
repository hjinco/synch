import {
  groupPullByResources, initSync, mergeText3, planConflict, planPull, planPush,
  planLocalChange, planReconcile, planRejection, planUpload, pushBatchSize, restoreScanBaselines,
  PullRun, PushRun, RecoveryRun, Schedule, selectManifest, wasmBase64,
} from "./bindings.js";

const plans = {
  groupPullByResources, planConflict, planPull, planPush,
  planLocalChange, planReconcile, planRejection, planUpload, restoreScanBaselines, selectManifest,
};
const bindings = { mergeText3, pushBatchSize, PullRun, PushRun, RecoveryRun, Schedule, plans };
let initialized = false;

// Keep the existing synchronous planner API and defer compilation until first use.
export function wasmRuntime() {
  if (!initialized) {
    initSync({ module: Uint8Array.from(atob(wasmBase64), char => char.charCodeAt(0)) });
    initialized = true;
  }
  return bindings;
}

export function runPlan(name: keyof typeof plans, input: unknown): unknown {
  return JSON.parse(wasmRuntime().plans[name](JSON.stringify(input)));
}
