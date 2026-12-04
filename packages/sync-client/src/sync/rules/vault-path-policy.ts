import {
  isPathUnderFolders,
  pathHasHiddenSegment,
  shouldSyncPath,
  type SyncFileRules,
} from "./file-rules";
import { classifySyncPath } from "./reserved-paths";
import {
  isDeniedVaultConfigPath,
  shouldSyncVaultConfigPath,
  type VaultConfigSyncRules,
} from "./vault-config-rules";
import { isPortableVaultPath } from "./portable-path";

/** Rule-only decisions are stable until the rules change. An asynchronous
 * decision can depend on the current spelling of a folder on disk. */
export type DeviceFileExclusion = (path: string) => boolean | Promise<boolean>;

export type VaultPathPolicyDecision =
  | { kind: "sync" }
  | { kind: "ignore-local" }
  | { kind: "forbidden" };

export interface VaultPathPolicyRules {
  fileRules: SyncFileRules;
  vaultConfigRules: VaultConfigSyncRules;
  configDir: string;
}

export function decideVaultPathSync(
  path: string,
  rules: VaultPathPolicyRules,
): VaultPathPolicyDecision {
  const kind = classifyVaultPath(path, rules.configDir);
  if (kind === "reserved-never-sync") return { kind: "forbidden" };

  const sync = kind === "reserved-config-managed"
    ? shouldSyncVaultConfigPath(path, rules.vaultConfigRules, rules.configDir)
    : shouldSyncPath(path, rules.fileRules, rules.configDir);
  return sync ? { kind: "sync" } : { kind: "ignore-local" };
}

/** Managed configuration has its own selection and conflict policy. */
export function isExcludedByDeviceFileRules(path: string, rules: VaultPathPolicyRules): boolean {
  return classifySyncPath(path, rules.configDir) === "normal" &&
    !shouldSyncPath(path, rules.fileRules, rules.configDir);
}

export function shouldApplyRemoteVaultPath(
  path: string,
  rules: VaultPathPolicyRules,
  options: { deleted?: boolean } = {},
): boolean {
  // A tombstone cannot create an incompatible path. Allow it through so
  // clients upgraded from versions that synced such paths can remove the
  // already-tracked local file.
  if (!options.deleted && !isPortableVaultPath(path)) {
    return false;
  }
  const kind = classifyVaultPath(path, rules.configDir);
  if (kind === "reserved-never-sync") return false;
  if (kind === "reserved-config-managed") {
    return shouldSyncVaultConfigPath(path, rules.vaultConfigRules, rules.configDir);
  }

  return !pathHasHiddenSegment(path) || isPathUnderFolders(path, rules.fileRules.includedHiddenFolders);
}

export function shouldUseLatestRemoteVaultConfig(
  path: string,
  rules: Pick<VaultPathPolicyRules, "vaultConfigRules" | "configDir">,
): boolean {
  return (
    classifySyncPath(path, rules.configDir) === "reserved-config-managed" &&
    shouldSyncVaultConfigPath(path, rules.vaultConfigRules, rules.configDir)
  );
}

export function isForbiddenVaultPath(path: string, configDir: string): boolean {
  return classifyVaultPath(path, configDir) === "reserved-never-sync";
}

function classifyVaultPath(path: string, configDir: string) {
  const kind = classifySyncPath(path, configDir);
  if (kind === "reserved-never-sync" || isDeniedVaultConfigPath(path, configDir)) {
    return "reserved-never-sync";
  }
  return kind;
}
