import { syncStateCoordinator } from "../state/coordination";
import type { PullMode } from "../pull-contracts";
import { bindPush, type PushDeps } from "../runtime/push-io";
import { bindPull } from "../runtime/pull-io";
import type { PullDeps } from "../runtime/pull-deps";
import { bindScan, type ScanDeps } from "../runtime/scan-io";
import { lazyOperations } from "../wasm/runtime";

export type { PushDeps, PullDeps, ScanDeps };

// Isolated adapter tests supply their own store and exercise one operation at a time.
export const isolatedHost = {
  rules: () => { throw new Error("Unexpected config lookup"); },
  scan: async () => {},
  recover: async () => {},
  changed: () => new Error("Unexpected rules change"),
  restore: async () => 0,
  requestPull: () => {},
};

function state(store: object | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  return syncStateCoordinator(store);
}

export function testPush(deps: PushDeps) {
  const ops = lazyOperations();
  const { preparePush, ...other } = bindPush(ops, deps);
  return {
    ...other,
    async pushPendingMutations(
      session: Parameters<typeof preparePush>[0], progress = deps.onProgress,
      shouldYield?: () => boolean, options?: { priorityEntryIds?: readonly string[] },
    ) {
      return ops().pushPending(
        isolatedHost, state(deps.getSyncStore()), preparePush(session, progress),
        [...(options?.priorityEntryIds ?? [])], shouldYield,
      );
    },
  };
}

export function testPull(deps: PullDeps) {
  const ops = lazyOperations();
  const { preparePull, ...other } = bindPull(ops, deps);
  type Session = Parameters<typeof preparePull>[0];
  return {
    ...other,
    async pullOnce(session: Session, progress = deps.onProgress, mode: PullMode = "bidirectional") {
      return ops().pullOnce(isolatedHost, state(deps.getSyncStore()), preparePull(session, progress), mode === "read-only" ? "readOnly" : "scheduled");
    },
    async recoverEntryStates(session: Session, ids: string[], progress = deps.onProgress) {
      await ops().recoverEntryStates(isolatedHost, state(deps.getSyncStore()), preparePull(session, progress), ids);
    },
  };
}

export const testScan = (deps: ScanDeps) => ({ reconcileOnce: bindScan(lazyOperations(), deps) });
