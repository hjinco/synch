import * as bindings from "./bindings.js";

type PlanName =
  | "groupPullApplications" | "pendingAttempts"
  | "planLocalChange"
  | "restoreScanBaselines";

let initialized = false;

// Keep the existing synchronous planner API and defer compilation until first use.
export function wasmRuntime() {
  if (!initialized) {
    bindings.initSync({ module: Uint8Array.from(atob(bindings.wasmBase64), char => char.charCodeAt(0)) });
    initialized = true;
  }
  return bindings;
}

export function runPlan(name: PlanName, input: unknown): unknown {
  return JSON.parse(wasmRuntime()[name](JSON.stringify(input)));
}
