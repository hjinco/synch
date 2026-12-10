import { isReservedSyncPath } from "../wasm/bindings.js";

export { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES } from "./defaults";
export {
  normalizeSyncFileRules,
  normalizeVaultConfigSyncRules,
  getConflictOriginalPath,
  isForbiddenVaultPath,
  isImagePath,
  isPathUnderFolders,
  normalizeSyncConflictPolicy,
  normalizeVaultPath,
  pathHasHiddenSegment,
  isReservedSyncPath,
  shouldSyncPath,
  shouldSyncVaultConfigPath,
  vaultPathAliasKey,
} from "../wasm/bindings.js";

export function isNeverSyncReservedPath(path: string): boolean {
  // Without a config directory only permanently excluded paths are reserved.
  return isReservedSyncPath(path);
}
