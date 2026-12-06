import { type SyncFileRules, normalizeVaultPath, shouldSyncPath } from "@synch/sync-runtime/rules";
import { TAbstractFile, TFile } from "obsidian";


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
