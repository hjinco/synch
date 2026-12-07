import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";
import { list } from "../wasm/values";
import type { SyncFileRules } from "./types";

export const DEFAULT_SYNC_FILE_RULES: SyncFileRules = {
  includeImages: true,
  includeAudio: true,
  includeVideos: true,
  includePdf: true,
  includeOtherFiles: false,
  excludedFolders: [],
  includedHiddenFolders: [],
};

export function normalizeSyncFileRules(
  value: unknown,
  configDir = "",
): SyncFileRules {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      ...DEFAULT_SYNC_FILE_RULES,
      excludedFolders: [...DEFAULT_SYNC_FILE_RULES.excludedFolders],
      includedHiddenFolders: [...DEFAULT_SYNC_FILE_RULES.includedHiddenFolders],
    };
  }

  const record = value as Record<string, unknown>;
  return {
    includeImages: asBoolean(record.includeImages, DEFAULT_SYNC_FILE_RULES.includeImages),
    includeAudio: asBoolean(record.includeAudio, DEFAULT_SYNC_FILE_RULES.includeAudio),
    includeVideos: asBoolean(record.includeVideos, DEFAULT_SYNC_FILE_RULES.includeVideos),
    includePdf: asBoolean(record.includePdf, DEFAULT_SYNC_FILE_RULES.includePdf),
    includeOtherFiles: asBoolean(
      record.includeOtherFiles,
      DEFAULT_SYNC_FILE_RULES.includeOtherFiles,
    ),
    excludedFolders: normalizeExcludedFolders(record.excludedFolders),
    includedHiddenFolders: normalizeIncludedHiddenFolders(
      record.includedHiddenFolders,
      configDir,
    ),
  };
}

export function shouldSyncPath(
  path: string,
  rules: SyncFileRules,
  configDir = "",
): boolean {
  return wasmRuntime().shouldSyncPath(wasmPath(path), JSON.stringify(rules), wasmPath(configDir));
}

export function normalizeExcludedFolders(value: unknown): string[] {
  return normalizeFolders(value, false, "");
}

export function normalizeIncludedHiddenFolders(value: unknown, configDir = ""): string[] {
  return normalizeFolders(value, true, configDir);
}

function normalizeFolders(value: unknown, hidden: boolean, configDir: string): string[] {
  if (!Array.isArray(value)) return [];

  const entries = value.filter((entry): entry is string => typeof entry === "string");
  const wasm = wasmRuntime();
  const paths = readFolders(wasm.normalizeFolders(JSON.stringify(entries), hidden, wasmPath(configDir)));
  // Preserve the host locale's ordering before dropping descendants.
  paths.sort((left, right) => left.localeCompare(right));
  return readFolders(wasm.pruneFolders(JSON.stringify(paths)));
}

function readFolders(json: string): string[] {
  return list(JSON.parse(json)).map(path => {
    if (typeof path !== "string") throw new Error("Invalid folder from Wasm");
    return path;
  });
}

export function pathHasHiddenSegment(path: string): boolean {
  return wasmRuntime().pathHasHiddenSegment(wasmPath(path));
}

export function isPathUnderFolders(path: string, folders: readonly string[]): boolean {
  return wasmRuntime().isPathUnderFolders(wasmPath(path), JSON.stringify(folders));
}

export function isImagePath(path: string): boolean {
  return wasmRuntime().isImagePath(wasmPath(path));
}

export function getConflictOriginalPath(path: string): string | null {
  return wasmRuntime().getConflictOriginalPath(wasmPath(path)) ?? null;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}
