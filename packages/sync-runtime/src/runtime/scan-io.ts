import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncDiagnostics } from "../diagnostics/types";
import { SyncStateChangedError } from "../errors";
import { localIO } from "../state/mutation-io";
import { retrySyncStateWork, syncStateCoordinator } from "../state/coordination";
import type { SyncLocalEntryStore, SyncReconcileStore } from "../store/ports";
import type { SyncReconcileEntryUpdate } from "../store/records";
import { foldVaultPath } from "../vault/path-aliases";
import type { DeviceFileExclusion, SyncVaultFile, SyncVaultScanner } from "../vault/ports";
import type { Operations } from "../wasm/bindings.js";

type Store = SyncReconcileStore & Pick<SyncLocalEntryStore, "clearLocalState">;

export interface ScanDeps extends SyncContentRuntimeDeps {
  hashConcurrency?: number;
  scanner: SyncVaultScanner;
  shouldSyncPath(path: string): boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: DeviceFileExclusion;
  getSyncStore: () => Store | null;
  getRemoteVaultKey: () => Uint8Array;
  diagnostics?: Pick<SyncDiagnostics, "record">;
}

export interface ReconcileOnceResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}

export function bindScan(ops: () => Operations, deps: ScanDeps) {
  return async function reconcileOnce(): Promise<ReconcileOnceResult> {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const key = deps.getRemoteVaultKey();
    const operations = ops();
    const version = operations.version;
    return retrySyncStateWork(beginWrite => scan(operations, version, deps, store, key, beginWrite));
  };
}

async function scan(
  ops: Operations, version: number, deps: ScanDeps,
  store: Store, key: Uint8Array, beginWrite: () => void,
) {
  const { scanner, hashConcurrency = 8 } = deps;
  const watch = syncStateCoordinator(store).watch();
  const io = localIO(() => key, scanner);
  try {
    const files = new Map((await scanner.listFiles()).map(file => [file.path, file]));
    const snapshot = await store.listReconcileEntryStates();
    const device = (path: string) => !!deps.isDeviceFileExcluded?.(path);
    const checked = new Map<string, Promise<boolean>>();
    const excluded = (path: string) => {
      if (device(path)) return true;
      const known = checked.get(path);
      if (known) return known;
      const decision = deps.isExcludedAlias?.(path) ?? (deps.isDeviceFileExcluded && scanner.lookupFile
        ? scanner.lookupFile(path).then(file => !!file && device(file.path)) : false);
      if (typeof decision !== "boolean") checked.set(path, decision);
      return decision;
    };
    // Each lookup can return a new file object even when its spelling is unchanged.
    // Keep the exact receiver selected by the scan until hashing completes.
    const handles: SyncVaultFile[] = [];
    const describe = (file: SyncVaultFile) => ({
      path: file.path, mtime: file.mtime, size: file.size, handle: handles.push(file) - 1,
    });
    const listing: ReturnType<typeof describe>[] = [];
    for (const file of files.values()) {
      const decision = excluded(file.path);
      if (!(typeof decision === "boolean" ? decision : await decision)) listing.push(describe(file));
    }
    const baselines: SyncReconcileEntryUpdate[] = [];
    const batches: SyncReconcileEntryUpdate[][] = [];
    const result = await ops.reconcile(watch, {
      stale: () => new SyncStateChangedError(),
      ...io, device, fold: foldVaultPath,
      files: async (offset, count) => listing.slice(offset, offset + count),
      entries: async (offset, count) => snapshot.slice(offset, offset + count),
      included: path => deps.shouldSyncPath(path),
      excluded: async path => excluded(path),
      excludedAlias: async path => !!await deps.isExcludedAlias?.(path),
      hidden: async path => !!await scanner.isExcludedPath?.(path),
      async lookup(path) {
        const file = await scanner.lookupFile?.(path);
        return file ? describe(file) : null;
      },
      hash(handle) {
        const file = handles[handle];
        return deps.contentRuntime.hashFile(file.path, file.size, () => file.readBytes());
      },
      async stage(atomic, updates) {
        if (atomic) baselines.push(...updates);
        else batches.push(updates);
      },
      async commit(excludedIds) {
        if (ops.version !== version) throw new DeviceFileRulesChangedError();
        beginWrite();
        for (const id of excludedIds) await store.clearLocalState(id);
        if (baselines.length) await store.applyReconcileEntryUpdates(baselines);
        for (const batch of batches) await store.applyReconcileEntryUpdates(batch);
      },
    }, {
      lookup: !!scanner.lookupFile, aliases: !!scanner.areSameFilePaths, exclusions: !!scanner.isExcludedPath,
      concurrency: Number.isFinite(hashConcurrency) ? Math.min(0xffffffff, Math.max(1, Math.floor(hashConcurrency))) : 1,
    }, version);
    for (const path of result.queuedDeletes) {
      deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
    }
    return {
      filesScanned: result.filesScanned, filesQueuedForUpsert: result.filesQueuedForUpsert,
      filesQueuedForDelete: result.queuedDeletes.length,
    };
  } finally {
    watch.free();
    io.dispose();
  }
}
