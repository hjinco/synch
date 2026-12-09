import { createSyncCryptoContext } from "../crypto/crypto";
import { stateStore, syncStateCoordinator } from "../state/coordination";
import type { PullMode } from "../pull-contracts";
import { bindPush, type PushDeps } from "../host/uploads";
import { bindPull } from "../host/downloads";
import type { PullDeps } from "../host/downloads";
import { bindScan, type ScanDeps } from "../host/local";
import type { Journal } from "../host/journal";
import type { RuntimeIO } from "../host/remote";
import { wasmRuntime } from "../wasm";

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
};

function attach(runtime: import("../bindings.js").SyncRuntime, store: object | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  runtime.setLocalState(syncStateCoordinator(store));
}

// Exercise the same recovery gate as local vault events, without a second WASM entry point.
export function replayJournal(store: object, journal: Journal) {
  const ops = wasmRuntime().SyncRuntime.isolated({ ...isolatedHost, journal: () => journal });
  attach(ops, store);
  return ops.handleLocalChange({
    path: value => value,
    localOnly: false,
    open: () => { throw new Error("Unexpected event"); },
    queued: () => { throw new Error("Unexpected mutation"); },
  }, { operation: "delete", path: "" }, () => false);
}

export function testPush(deps: PushDeps & { scan?: ScanDeps }) {
  const host = deps.scan ? { ...isolatedHost, prepareScan: bindScan(deps.scan) } : isolatedHost;
  const ops = wasmRuntime().SyncRuntime.isolated(host);
  const preparePush = bindPush(deps);
  async function listBlockedSyncFiles() {
    const store = deps.getSyncStore();
    if (!store) return [];
    const crypto = createSyncCryptoContext(deps.getRemoteVaultKey());
    try {
      return await ops.listBlockedFiles(store, crypto.share());
    } finally {
      crypto.dispose();
    }
  }

  return {
    listBlockedSyncFiles,
    async unblockFileSizeBlockedMutations(limit: number) {
      const store = deps.getSyncStore();
      if (!store) throw new Error("Sync store is not initialized.");
      return ops.unblockUploads(syncStateCoordinator(store), stateStore(store), store, limit);
    },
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
  const ops = wasmRuntime().SyncRuntime.isolated(isolatedHost);
  const { preparePull, journal, selection } = bindPull(deps);
  type Session = Parameters<typeof preparePull>[0];
  return {
    async hasNewlyIncludedFiles() {
      const current = selection();
      if (!current) return false;
      attach(ops, current.tables);
      return ops.hasNewlyIncludedFiles(current);
    },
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
  const ops = wasmRuntime().SyncRuntime.isolated({ ...isolatedHost, prepareScan: bindScan(deps) });
  return {
    deps,
    async reconcileOnce() {
      attach(ops, deps.getSyncStore());
      return ops.reconcileOnce();
    },
  };
}
