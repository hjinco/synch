import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncDiagnostics } from "../diagnostics/types";
import { localIO } from "../state/mutation-io";
import { retrySyncStateWork, syncStateCoordinator, syncStateKeys } from "../state/concurrency/coordinator";
import type { SyncLocalEntryStore, SyncReconcileStore } from "../store/ports";
import type { SyncReconcileEntryUpdate } from "../store/records";
import { foldVaultPath } from "../vault/path-aliases";
import type { DeviceFileExclusion, SyncVaultFile, SyncVaultScanner } from "../vault/ports";
import { wasmRuntime } from "../wasm/runtime";

type Store = SyncReconcileStore & Pick<SyncLocalEntryStore, "clearLocalState">;

export interface SyncLocalReconcileServiceDeps extends SyncContentRuntimeDeps {
  hashConcurrency?: number;
  scanner: SyncVaultScanner;
  shouldSyncPath(path: string): boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: DeviceFileExclusion;
  getSyncStore: () => Store | null;
  getRemoteVaultKey: () => Uint8Array;
  diagnostics?: Pick<SyncDiagnostics, "record">;
  onCanceledDeletes?: (entries: Map<string, string>) => void;
}

export interface ReconcileOnceResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}

export class SyncLocalReconcileService {
  constructor(private readonly deps: SyncLocalReconcileServiceDeps) {}

  async reconcileOnce(checkSelection?: () => void): Promise<ReconcileOnceResult> {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const key = this.deps.getRemoteVaultKey();
    return retrySyncStateWork(() => scan(this.deps, store, key, checkSelection));
  }
}

async function scan(deps: SyncLocalReconcileServiceDeps, store: Store, key: Uint8Array, checkSelection?: () => void) {
  const { scanner, hashConcurrency = 8 } = deps;
  const coordinator = syncStateCoordinator(store);
  const watch = coordinator.watch();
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
    const result = await wasmRuntime().reconcileLocal({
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
        const updates = [...baselines, ...batches.flat()];
        const ids = new Set(updates.map(u => u.entryId));
        const paths = snapshot.filter(e => ids.has(e.entryId)).flatMap(e => [e.local?.path, e.remote?.path]);
        const keys = syncStateKeys({ entryIds: [...ids], paths: paths.concat(updates.map(u => u.local?.path)) });
        await coordinator.run(keys, async () => {
          checkSelection?.();
          for (const id of excludedIds) await store.clearLocalState(id);
          if (baselines.length) await store.applyReconcileEntryUpdates(baselines);
          for (const batch of batches) await store.applyReconcileEntryUpdates(batch);
        }, [watch]);
      },
    }, {
      lookup: !!scanner.lookupFile, aliases: !!scanner.areSameFilePaths, exclusions: !!scanner.isExcludedPath,
      concurrency: Number.isFinite(hashConcurrency) ? Math.min(0xffffffff, Math.max(1, Math.floor(hashConcurrency))) : 1,
    });
    deps.onCanceledDeletes?.(new Map(result.canceledDeletes));
    for (const path of result.queuedDeletes) {
      deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
    }
    return {
      filesScanned: result.filesScanned, filesQueuedForUpsert: result.filesQueuedForUpsert,
      filesQueuedForDelete: result.queuedDeletes.length,
    };
  } finally {
    watch.dispose();
    io.dispose();
  }
}
