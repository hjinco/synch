const NEVER_SYNC_RESERVED_SEGMENTS = new Set([
  ".git",
  ".trash",
  ".synch",
  "node_modules",
]);

export type SyncPathSafetyClass =
  | "normal"
  | "reserved-never-sync"
  | "reserved-config-managed";

export function classifySyncPath(
  path: string,
  configDir = "",
): SyncPathSafetyClass {
  const normalized = normalizeVaultPath(path);
  if (!normalized) {
    return "normal";
  }

  const segments = normalized.split("/");
  if (segments.some((segment) => NEVER_SYNC_RESERVED_SEGMENTS.has(segment))) {
    return "reserved-never-sync";
  }

  if (configDir && segments[0] === configDir) {
    return "reserved-config-managed";
  }

  return "normal";
}

export function isReservedSyncPath(path: string, configDir = ""): boolean {
  return classifySyncPath(path, configDir) !== "normal";
}

export function isNeverSyncReservedPath(path: string): boolean {
  return classifySyncPath(path) === "reserved-never-sync";
}

export function normalizeVaultPath(path: string): string {
  return path.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}
