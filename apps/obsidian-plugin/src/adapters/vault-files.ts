import { type SyncFileRules, normalizeVaultPath, shouldSyncPath } from "@synch/sync-runtime/rules";
import { SyncStateChangedError, type SyncVaultFile } from "@synch/sync-runtime/vault";
import { type DataAdapter, type Stat, TAbstractFile, TFile } from "obsidian";

export function asSyncableFile(
  file: TAbstractFile,
  rules: SyncFileRules,
  configDir = "",
): TFile | null {
  return file instanceof TFile && isSyncableVaultPath(file.path, rules, configDir)
    ? file
    : null;
}

export function isSyncableVaultPath(
  path: string,
  rules: SyncFileRules,
  configDir = "",
): boolean {
  const normalized = normalizeVaultPath(path);
  return !!normalized && shouldSyncPath(normalized, rules, configDir);
}

export async function readAdapterBytes(adapter: DataAdapter, path: string): Promise<Uint8Array> {
  return new Uint8Array(await adapter.readBinary(path));
}

// Unindexed files have only a stored path. Indexed scans also check the live
// TFile against the listed path to detect renames.
export function adapterFile(adapter: DataAdapter, path: string, stat: Stat): SyncVaultFile {
  return { path, mtime: stat.mtime, size: stat.size, readBytes: () => readAdapterBytes(adapter, path) };
}

export async function scanAdapterFolder(
  adapter: DataAdapter,
  root: string,
  options: {
    includeFolder?(path: string): boolean;
    includeFile(path: string): boolean;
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
    for (const path of listed.files) {
      if (!options.includeFile(path)) continue;
      const stat = await adapter.stat(path);
      // A missing entry may be the destination of a rename. Retry the whole listing.
      if (stat?.type !== "file") throw new SyncStateChangedError();
      options.onFile(adapterFile(adapter, path, stat));
    }
  }

  await visit(root);
}
