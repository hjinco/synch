import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncDiagnostics } from "../diagnostics/types";
import { SyncStateChangedError } from "../errors";
import { localIO } from "../state/mutation-io";
import { syncStateCoordinator } from "../state/coordination";
import type { SyncLocalEntryStore, SyncReconcileStore } from "../store/ports";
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
    const { scanner, hashConcurrency = 8 } = deps;
    const io = localIO(() => key, scanner);
    try {
      const result = await operations.reconcile(syncStateCoordinator(store), async () => {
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
        return {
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
          checkRules() {
            if (operations.version !== version) throw new DeviceFileRulesChangedError();
          },
          clearLocal: id => store.clearLocalState(id),
          applyBatch: updates => store.applyReconcileEntryUpdates(updates),
        };
      }, {
        lookup: !!scanner.lookupFile, aliases: !!scanner.areSameFilePaths, exclusions: !!scanner.isExcludedPath,
        concurrency: Number.isFinite(hashConcurrency) ? Math.min(0xffffffff, Math.max(1, Math.floor(hashConcurrency))) : 1,
      }, version, error => error instanceof SyncStateChangedError);
      for (const path of result.queuedDeletes) {
        deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
      }
      return {
        filesScanned: result.filesScanned, filesQueuedForUpsert: result.filesQueuedForUpsert,
        filesQueuedForDelete: result.queuedDeletes.length,
      };
    } finally {
      io.dispose();
    }
  };
}
