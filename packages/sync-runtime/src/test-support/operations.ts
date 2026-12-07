import { syncStateCoordinator } from "../state/coordination";
import type { PullMode } from "../pull-contracts";
import { bindPush, type PushDeps } from "../runtime/push-io";
import { bindPull } from "../runtime/pull-io";
import type { PullDeps } from "../runtime/pull-deps";
import { bindScan, type ScanDeps } from "../runtime/scan-io";
import type { Journal } from "../wasm/recovery-ports";
import type { RuntimeIO } from "../wasm/operation-ports";
import { lazyOperations, wasmRuntime } from "../wasm/runtime";

export type { PushDeps, PullDeps, ScanDeps };

// Isolated adapter tests supply their own store and exercise one operation at a time.
export const isolatedHost: RuntimeIO = {
  rules: () => { throw new Error("Unexpected config lookup"); },
  begin: () => ({ report: async () => {}, finish: async () => {} }),
  scanning: () => {},
  prepareScan: () => { throw new Error("Unexpected rescan"); },
  journal: () => undefined,
  changed: () => new Error("Unexpected rules change"),
  config: () => { throw new Error("Unexpected config restore"); },
  requestPull: () => {},
};

function state(store: object | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  return syncStateCoordinator(store);
}

// Exercise the same recovery gate as local vault events, without a second WASM entry point.
export function replayJournal(store: object, journal: Journal) {
  const { Operations } = wasmRuntime();
  const ops = new Operations();
  ops.attachState(state(store));
  return ops.handleLocalChange({ ...isolatedHost, journal: () => journal }, {
    path: value => value,
    localOnly: false,
    open: () => { throw new Error("Unexpected event"); },
    queued: () => { throw new Error("Unexpected mutation"); },
  }, { operation: "delete", path: "" }, () => false);
}

export function testPush(deps: PushDeps & { scan?: ScanDeps }) {
  const ops = lazyOperations();
  const host = deps.scan ? { ...isolatedHost, prepareScan: bindScan(deps.scan) } : isolatedHost;
  const { preparePush, ...other } = bindPush(ops, deps);
  return {
    ...other,
    async pushPendingMutations(
      session: Parameters<typeof preparePush>[0], progress = deps.onProgress,
      shouldYield?: () => boolean, options?: { priorityEntryIds?: readonly string[] },
    ) {
      const coordinator = state(deps.getSyncStore());
      ops().attachState(coordinator);
      return ops().pushPending(
        host, coordinator, preparePush(session, progress),
        [...(options?.priorityEntryIds ?? [])], shouldYield,
      );
    },
  };
}

export function testPull(deps: PullDeps) {
  const ops = lazyOperations();
  const { preparePull, journal, ...other } = bindPull(ops, deps);
  type Session = Parameters<typeof preparePull>[0];
  return {
    ...other,
    async recoverPendingWrites() {
      const pending = journal();
      const store = deps.getSyncStore();
      if (pending && store) await replayJournal(store, pending);
    },
    async pullOnce(session: Session, progress = deps.onProgress, mode: PullMode = "bidirectional") {
      return ops().pullOnce(isolatedHost, state(deps.getSyncStore()), preparePull(session, progress), mode === "read-only" ? "readOnly" : "scheduled");
    },
    async recoverEntryStates(session: Session, ids: string[], progress = deps.onProgress) {
      await ops().recoverEntryStates(isolatedHost, state(deps.getSyncStore()), preparePull(session, progress), ids);
    },
  };
}

export function testScan(deps: ScanDeps) {
  const ops = lazyOperations();
  const host = { ...isolatedHost, prepareScan: bindScan(deps) };
  return {
    deps,
    async reconcileOnce() {
      ops().attachState(state(deps.getSyncStore()));
      return ops().reconcile(host);
    },
  };
}
