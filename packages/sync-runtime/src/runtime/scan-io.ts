import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncDiagnostics } from "../diagnostics/types";
import { SyncStateChangedError } from "../errors";
import { localIO } from "../state/mutation-io";
import type { ScanResult, ScanWork } from "../wasm/local-ports";
import type { SyncEntryTables } from "../store/ports";
import { wasmPath } from "../rules/wasm-path";
import { foldVaultPath } from "../vault/path-aliases";
import type { DeviceFileExclusion, SyncVaultFile, SyncVaultScanner } from "../vault/ports";

/** Rust reads the entry records directly. */
type Store = SyncEntryTables;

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

export type ReconcileOnceResult = ScanResult;

export function bindScan(deps: ScanDeps) {
  return function prepareScan(): ScanWork {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const key = deps.getRemoteVaultKey();
    const { scanner } = deps;
    const io = localIO(() => key, scanner);
    return {
      options: {
        lookup: !!scanner.lookupFile, aliases: !!scanner.areSameFilePaths, exclusions: !!scanner.isExcludedPath,
        concurrency: deps.hashConcurrency,
      },
      stale: error => error instanceof SyncStateChangedError,
      deleted(paths) {
        for (const path of paths) {
          deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
        }
      },
      dispose: () => io.dispose(),
      async open() {
        const files = new Map((await scanner.listFiles()).map(file => [file.path, file]));
        const device = (path: string) => !!deps.isDeviceFileExcluded?.(path);
        // Each lookup can return a new file object even when its spelling is unchanged.
        // Keep the exact receiver selected by the scan until hashing completes.
        const handles: SyncVaultFile[] = [];
        const describe = (file: SyncVaultFile) => ({
          path: wasmPath(file.path), mtime: file.mtime, size: file.size, handle: handles.push(file) - 1,
        });
        const listing = Array.from(files.values(), describe);
        const lookupAlias = !!deps.isDeviceFileExcluded && !!scanner.lookupFile;
        return {
          stale: () => new SyncStateChangedError(),
          ...io, device, fold: foldVaultPath,
          files: async (offset, count) => listing.slice(offset, offset + count),
          included: path => deps.shouldSyncPath(path),
          // Without a dedicated resolver Rust can check the spelling returned by lookup.
          excludedAlias: path => deps.isExcludedAlias?.(path) ?? (lookupAlias ? undefined : false),
          hidden: async path => !!await scanner.isExcludedPath?.(path),
          async lookup(path) {
            const file = await scanner.lookupFile?.(path);
            return file ? describe(file) : null;
          },
          hash(handle) {
            const file = handles[handle];
            return deps.contentRuntime.hashFile(file.path, file.size, () => file.readBytes());
          },
          tables: store,
        };
      },
    };
  };
}
