import { isReservedSyncPath, normalizeSyncFolders } from "../bindings.js";
import type { SyncFileRules, VaultConfigSyncRules } from "./types";

export {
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
} from "../bindings.js";

export const DEFAULT_SYNC_FILE_RULES: SyncFileRules = {
  includeImages: true,
  includeAudio: true,
  includeVideos: true,
  includePdf: true,
  includeOtherFiles: false,
  excludedFolders: [],
  includedHiddenFolders: [],
};

export const DEFAULT_VAULT_CONFIG_SYNC_RULES: VaultConfigSyncRules = {
  enabled: false,
  mainSettings: true,
  appearance: true,
  themesAndSnippets: true,
  hotkeys: true,
  corePluginList: true,
  corePluginData: true,
  communityPluginList: false,
  communityPluginFiles: false,
  communityPluginData: false,
};

/** Stored settings may be missing fields or hold values of other types. */
function settings<T extends object>(defaults: T, value: unknown): T {
  const rules = { ...defaults };
  if (!value || typeof value !== "object" || Array.isArray(value)) return rules;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(rules) as (keyof T)[]) {
    if (typeof rules[key] === "boolean" && typeof record[key as string] === "boolean") {
      rules[key] = record[key as string] as T[keyof T];
    }
  }
  return rules;
}

export function normalizeSyncFileRules(value: unknown, configDir = ""): SyncFileRules {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    ...settings(DEFAULT_SYNC_FILE_RULES, value),
    ...normalizeSyncFolders(record.excludedFolders, record.includedHiddenFolders, configDir),
  };
}

export function normalizeVaultConfigSyncRules(value: unknown): VaultConfigSyncRules {
  return settings(DEFAULT_VAULT_CONFIG_SYNC_RULES, value);
}

export function isNeverSyncReservedPath(path: string): boolean {
  // Without a config directory only permanently excluded paths are reserved.
  return isReservedSyncPath(path);
}
