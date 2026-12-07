import { bindPush, type PushDeps } from "../runtime/push-io";
import { bindPull } from "../runtime/pull-io";
import type { PullDeps } from "../runtime/pull-deps";
import { bindScan, type ScanDeps } from "../runtime/scan-io";
import { lazyOperations } from "../wasm/runtime";

export type { PushDeps, PullDeps, ScanDeps };

// Isolated adapter tests supply their own store and exercise one operation at a time.
const host = {
  rules: () => { throw new Error("Unexpected config lookup"); },
  scan: async () => {},
  recover: async () => {},
  changed: () => new Error("Unexpected rules change"),
  restore: async () => 0,
  requestPull: () => {},
};

export const testPush = (deps: PushDeps) => bindPush(lazyOperations(), host, deps);
export const testPull = (deps: PullDeps) => bindPull(lazyOperations(), host, deps);
export const testScan = (deps: ScanDeps) => ({ reconcileOnce: bindScan(lazyOperations(), deps) });
