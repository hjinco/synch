import { wasmRuntime } from "../wasm/runtime";
import type { SyncConflictPolicy, SyncFileRules, VaultConfigSyncRules } from "./types";

// Rust decides every path rule and rejects paths that are not valid UTF-16.
// These forward to it and keep the module lazy, so loading Obsidian does not
// compile the Wasm module before sync needs it.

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
  const wasm = wasmRuntime();
  return {
    ...settings(DEFAULT_SYNC_FILE_RULES, value),
    excludedFolders: wasm.normalizeFolders(record.excludedFolders, false, ""),
    includedHiddenFolders: wasm.normalizeFolders(record.includedHiddenFolders, true, configDir),
  };
}

export function normalizeVaultConfigSyncRules(value: unknown): VaultConfigSyncRules {
  return settings(DEFAULT_VAULT_CONFIG_SYNC_RULES, value);
}

export function normalizeSyncConflictPolicy(value: unknown): SyncConflictPolicy {
  return wasmRuntime().normalizeSyncConflictPolicy(value);
}

export function shouldSyncPath(path: string, rules: SyncFileRules, configDir = ""): boolean {
  return wasmRuntime().shouldSyncPath(path, rules, configDir);
}

export function shouldSyncVaultConfigPath(path: string, rules: VaultConfigSyncRules, configDir: string): boolean {
  return wasmRuntime().shouldSyncVaultConfigPath(path, rules, configDir);
}

export function isReservedSyncPath(path: string, configDir = ""): boolean {
  return wasmRuntime().classifySyncPath(path, configDir) !== "normal";
}

export function isNeverSyncReservedPath(path: string): boolean {
  return wasmRuntime().classifySyncPath(path, "") === "reserved-never-sync";
}

export function isForbiddenVaultPath(path: string, configDir: string): boolean {
  return wasmRuntime().isForbiddenVaultPath(path, configDir);
}

export function normalizeVaultPath(path: string): string {
  return wasmRuntime().normalizeVaultPath(path);
}

export function pathHasHiddenSegment(path: string): boolean {
  return wasmRuntime().pathHasHiddenSegment(path);
}

export function isPathUnderFolders(path: string, folders: readonly string[]): boolean {
  return wasmRuntime().isPathUnderFolders(path, [...folders]);
}

export function isImagePath(path: string): boolean {
  return wasmRuntime().isImagePath(path);
}

export function getConflictOriginalPath(path: string): string | null {
  return wasmRuntime().getConflictOriginalPath(path);
}
