import type { PullMode } from "../pull-contracts";
import { bindPush, type PushDeps as Uploads } from "../host/uploads";
import { bindPull, type PullDeps as Downloads } from "../host/downloads";
import { bindScan, type ScanDeps as Scan } from "../host/local";
import type { Journal } from "../host/journal";
import type { SyncStore } from "../store/ports";
import { testSessionRuntime } from "./platform";

type WithStore<T> = Omit<T, "getSyncStore"> & { getSyncStore(): SyncStore | null };
export type PushDeps = WithStore<Uploads>;
export type PullDeps = WithStore<Downloads>;
export type ScanDeps = WithStore<Scan>;

function attach(runtime: import("../bindings.js").SyncRuntime, store: SyncStore | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  runtime.setStore(store);
}

// Exercise the same recovery gate as local vault events, without a second WASM entry point.
export function replayJournal(store: SyncStore, journal: Journal) {
  const ops = testSessionRuntime({ journal: () => journal });
  attach(ops, store);
  return ops.handleLocalChange({
    path: value => value,
    localOnly: false,
    open: () => { throw new Error("Unexpected event"); },
    queued: () => { throw new Error("Unexpected mutation"); },
  }, { operation: "delete", path: "" }, () => false);
}

export function testPush(deps: PushDeps & { scan?: ScanDeps }) {
  const ops = testSessionRuntime(deps.scan ? { prepareScan: bindScan(deps.scan) } : {});
  const preparePush = bindPush(deps);
  return {
    async pushPendingMutations(
      session: Parameters<typeof preparePush>[0], progress = deps.onProgress,
      shouldYield?: () => boolean, options?: { priorityEntryIds?: readonly string[] },
    ) {
      attach(ops, deps.getSyncStore());
      return ops.pushPending(
        preparePush(session, progress),
        [...(options?.priorityEntryIds ?? [])], shouldYield,
      );
    },
  };
}

export function testPull(deps: PullDeps) {
  const ops = testSessionRuntime();
  const { preparePull, journal } = bindPull(deps);
  type Session = Parameters<typeof preparePull>[0];
  return {
    async recoverPendingWrites() {
      const pending = journal();
      const store = deps.getSyncStore();
      if (pending && store) await replayJournal(store, pending);
    },
    async pullOnce(session: Session, progress = deps.onProgress, mode: PullMode = "bidirectional") {
      attach(ops, deps.getSyncStore());
      return ops.pullOnce(preparePull(session, progress), mode === "read-only" ? "readOnly" : "scheduled");
    },
    async recoverEntryStates(session: Session, ids: string[], progress = deps.onProgress) {
      attach(ops, deps.getSyncStore());
      await ops.recoverEntryStates(preparePull(session, progress), ids);
    },
  };
}

export function testScan(deps: ScanDeps) {
  const ops = testSessionRuntime({ prepareScan: bindScan(deps) });
  return {
    deps,
    async reconcileOnce() {
      attach(ops, deps.getSyncStore());
      return ops.reconcileOnce();
    },
  };
}
