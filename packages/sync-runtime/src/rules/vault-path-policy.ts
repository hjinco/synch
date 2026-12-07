import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";
import { flag, record } from "../wasm/values";
import type { PathSelection, VaultPathPolicyRules } from "./types";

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
  const result = record(JSON.parse(wasmRuntime().selectPath(wasmPath(path), JSON.stringify(rules), deleted)));
  return {
    included: flag(result.included),
    excludedByDevice: flag(result.excludedByDevice),
    managedConfig: flag(result.managedConfig),
    acceptRemote: flag(result.acceptRemote),
    preferRemote: flag(result.preferRemote),
  };
}

export function isForbiddenVaultPath(path: string, configDir: string): boolean {
  return wasmRuntime().isForbiddenVaultPath(wasmPath(path), wasmPath(configDir));
}
