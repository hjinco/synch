import { SyncStateChangedError, type SyncVaultFile } from "@synch/sync-runtime/vault";
import type { DataAdapter, Stat } from "obsidian";

export async function readAdapterBytes(adapter: DataAdapter, path: string): Promise<Uint8Array> {
  return new Uint8Array(await adapter.readBinary(path));
}

// Unindexed files have only a stored path. Indexed scans also check the live
// TFile against the listed path to detect renames.
export function adapterFile(adapter: DataAdapter, path: string, stat: Stat): SyncVaultFile {
  return { path, mtime: stat.mtime, size: stat.size, readBytes: () => readAdapterBytes(adapter, path) };
}

// Bound the number of paths serialized into Wasm per rule check.
export const PATH_BATCH_SIZE = 500;

export async function scanAdapterFolder(
  adapter: DataAdapter,
  root: string,
  options: {
    includeFolder?(path: string): boolean;
    filterFiles(paths: readonly string[]): Uint8Array;
    onFile(file: SyncVaultFile): void;
  },
): Promise<void> {
  const rootStat = await adapter.stat(root);
  if (!rootStat && await adapter.exists(root)) throw new SyncStateChangedError();
  if (rootStat?.type !== "folder") return;

  async function visit(folder: string): Promise<void> {
    const listed = await adapter.list(folder);
    for (const child of listed.folders) {
      if (!options.includeFolder || options.includeFolder(child)) await visit(child);
    }
    for (let offset = 0; offset < listed.files.length; offset += PATH_BATCH_SIZE) {
      const paths = listed.files.slice(offset, offset + PATH_BATCH_SIZE);
      const included = options.filterFiles(paths);
      for (const [index, path] of paths.entries()) {
        if (!included[index]) continue;
        const stat = await adapter.stat(path);
        // A missing entry may be the destination of a rename. Retry the whole listing.
        if (stat?.type !== "file") throw new SyncStateChangedError();
        options.onFile(adapterFile(adapter, path, stat));
      }
    }
  }

  await visit(root);
}
