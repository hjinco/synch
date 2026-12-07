import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";
import type { VaultConfigSyncRules } from "./types";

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

export function normalizeVaultConfigSyncRules(
  value: unknown,
): VaultConfigSyncRules {
  const rules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return rules;
  }

  const record = value as Record<string, unknown>;
  for (const key of Object.keys(rules) as (keyof VaultConfigSyncRules)[]) {
    const setting = record[key];
    if (typeof setting === "boolean") rules[key] = setting;
  }
  return rules;
}

export function shouldSyncVaultConfigPath(
  path: string,
  rules: VaultConfigSyncRules,
  configDir: string,
): boolean {
  return wasmRuntime().shouldSyncVaultConfigPath(wasmPath(path), JSON.stringify(rules), wasmPath(configDir));
}
