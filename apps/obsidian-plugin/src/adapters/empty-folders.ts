import { isForbiddenVaultPath, vaultPathAliasKey } from "@synch/sync-runtime/rules";
import type { DataAdapter } from "obsidian";

export function parentFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
}

export function hasDifferentParentFolder(from: string, to: string | null): boolean {
  const fromParent = parentFolder(from);
  if (!fromParent) return false;
  if (to === null) return true;
  const toParent = parentFolder(to);
  return vaultPathAliasKey(fromParent) !== vaultPathAliasKey(toParent);
}

function isProtectedFolder(folder: string, configDir: string): boolean {
  if (!folder) return true;
  const key = vaultPathAliasKey(folder);
  const normalizedConfigDir = configDir.replace(/^\/+|\/+$/g, "");
  const configKey = normalizedConfigDir ? vaultPathAliasKey(normalizedConfigDir) : "";
  if (configKey && (key === configKey || key.startsWith(`${configKey}/`))) return true;
  if (key === ".trash" || key.startsWith(".trash/")) return true;
  return isForbiddenVaultPath(folder, configDir);
}

/**
 * Walk upward from a removed or moved file's parent directory and remove
 * folders that are completely empty according to `adapter.list()`, using
 * non-recursive `rmdir(folder, false)`. Stops at any folder containing files
 * or subfolders (including excluded, hidden, or non-markdown files), protected
 * folders (configDir, `.trash`, forbidden paths), the vault root, or any error.
 */
export async function pruneEmptyParentFolders(
  adapter: DataAdapter,
  removedFilePath: string,
  configDir: string,
  signal?: AbortSignal | null,
): Promise<void> {
  if (typeof adapter.rmdir !== "function") return;

  let folder = parentFolder(removedFilePath);
  while (folder) {
    if (signal?.aborted || isProtectedFolder(folder, configDir)) return;
    try {
      const listed = await adapter.list(folder);
      if (listed.files.length > 0 || listed.folders.length > 0) return;
      await adapter.rmdir(folder, false);
    } catch {
      // Best-effort cleanup: a concurrent file creation (ENOTEMPTY), a sibling
      // removal (ENOENT), or a storage error must never fail a completed sync write.
      return;
    }
    folder = parentFolder(folder);
  }
}
