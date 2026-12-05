import { normalizeVaultPath } from "./reserved-paths";

export interface VaultConfigSyncRules {
  enabled: boolean;
  mainSettings: boolean;
  appearance: boolean;
  themesAndSnippets: boolean;
  hotkeys: boolean;
  corePluginList: boolean;
  corePluginData: boolean;
  communityPluginList: boolean;
  communityPluginFiles: boolean;
  communityPluginData: boolean;
}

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

const SYNCH_PLUGIN_CONFIG_PREFIX = "plugins/synch/";
const DEVICE_LOCAL_CONFIG_PATHS = new Set([
  "workspace.json",
  "workspace-mobile.json",
]);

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

const ROOT_SETTINGS = new Map<string, keyof VaultConfigSyncRules>([
  ["app.json", "mainSettings"],
  ["appearance.json", "appearance"],
  ["hotkeys.json", "hotkeys"],
  ["core-plugins.json", "corePluginList"],
  ["core-plugins-migration.json", "corePluginList"],
  ["community-plugins.json", "communityPluginList"],
]);

export function shouldSyncVaultConfigPath(
  path: string,
  rules: VaultConfigSyncRules,
  configDir: string,
): boolean {
  if (!rules.enabled) {
    return false;
  }

  const relativePath = getConfigRelativePath(path, configDir);
  if (!relativePath || isDeniedConfigRelativePath(relativePath)) {
    return false;
  }

  if (!relativePath.includes("/")) {
    const setting = ROOT_SETTINGS.get(relativePath);
    if (setting) return Boolean(rules[setting]);
    return Boolean(rules.corePluginData && relativePath.endsWith(".json"));
  }
  if (relativePath.startsWith("themes/") || relativePath.startsWith("snippets/")) {
    return Boolean(rules.themesAndSnippets);
  }

  const parts = relativePath.split("/");
  if (parts.length !== 3 || parts[0] !== "plugins") return false;
  const filename = parts[2];
  if (filename === "data.json") return Boolean(rules.communityPluginData);
  return (
    Boolean(rules.communityPluginFiles) &&
    ["manifest.json", "main.js", "styles.css"].includes(filename)
  );
}

export function isDeniedVaultConfigPath(
  path: string,
  configDir: string,
): boolean {
  const relativePath = getConfigRelativePath(path, configDir);
  return relativePath !== null && isDeniedConfigRelativePath(relativePath);
}

function getConfigRelativePath(path: string, configDir: string): string | null {
  const normalizedPath = normalizeVaultPath(path);
  const normalizedConfigDir = normalizeVaultPath(configDir);
  if (!normalizedConfigDir) {
    return null;
  }
  if (normalizedPath === normalizedConfigDir) {
    return "";
  }
  if (!normalizedPath.startsWith(`${normalizedConfigDir}/`)) {
    return null;
  }

  return normalizedPath.slice(normalizedConfigDir.length + 1);
}

function isDeniedConfigRelativePath(relativePath: string): boolean {
  return (
    DEVICE_LOCAL_CONFIG_PATHS.has(relativePath) ||
    relativePath.startsWith(SYNCH_PLUGIN_CONFIG_PREFIX) ||
    relativePath.includes(".sync-conflict-")
  );
}
