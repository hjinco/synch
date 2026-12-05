import type { PathSelection, VaultPathPolicyRules } from "../contracts/rules";
import { isPathUnderFolders, pathHasHiddenSegment, shouldSyncPath } from "./file-rules";
import { isPortableVaultPath } from "./portable-path";
import { classifySyncPath } from "./reserved-paths";
import { isDeniedVaultConfigPath, shouldSyncVaultConfigPath } from "./vault-config-rules";

export function copyPathRules(rules: VaultPathPolicyRules): VaultPathPolicyRules {
  return {
    configDir: rules.configDir,
    fileRules: {
      ...rules.fileRules,
      excludedFolders: [...rules.fileRules.excludedFolders],
      includedHiddenFolders: [...rules.fileRules.includedHiddenFolders],
    },
    vaultConfigRules: { ...rules.vaultConfigRules },
  };
}

export function selectPath(path: string, rules: VaultPathPolicyRules, deleted = false): PathSelection {
  const kind = classifySyncPath(path, rules.configDir);
  const managedConfig = kind === "reserved-config-managed";
  const forbidden = kind === "reserved-never-sync" || isDeniedVaultConfigPath(path, rules.configDir);
  const selected = managedConfig
    ? shouldSyncVaultConfigPath(path, rules.vaultConfigRules, rules.configDir)
    : kind === "normal" && shouldSyncPath(path, rules.fileRules, rules.configDir);
  const included = !forbidden && selected;

  // A tombstone can remove an already tracked, non-portable path safely.
  const acceptRemote = !forbidden && (deleted || isPortableVaultPath(path)) && (managedConfig
    ? included
    : !pathHasHiddenSegment(path) || isPathUnderFolders(path, rules.fileRules.includedHiddenFolders));
  return {
    included,
    excludedByDevice: kind === "normal" && !selected,
    managedConfig,
    acceptRemote,
    preferRemote: managedConfig && included,
  };
}

export function isForbiddenVaultPath(path: string, configDir: string): boolean {
  return classifySyncPath(path, configDir) === "reserved-never-sync" || isDeniedVaultConfigPath(path, configDir);
}
