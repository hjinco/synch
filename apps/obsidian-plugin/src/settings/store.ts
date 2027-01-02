import {
  normalizeSyncConflictPolicy,
  type SyncConflictPolicy,
  normalizeSyncFileRules,
  type SyncFileRules,
  normalizeVaultConfigSyncRules,
  type VaultConfigSyncRules,
} from "@synch/sync-runtime/rules";
import type { PluginDataStoreLike } from "../adapters/plugin-data";
import { getDefaultApiBaseUrl, parseApiBaseUrlInput } from "../config";
import { normalizeSynchLanguagePreference, type SynchLanguagePreference } from "../i18n";
import {
  DEFAULT_SYNCH_PLUGIN_SETTINGS,
  normalizeSynchPluginSettings,
  normalizeSyncIntervalMs,
  type SynchPluginSettings,
  SYNCH_SETTINGS_KEY,
} from "./schema";

export type FileRuleUpdate = Partial<SyncFileRules> | ((current: SyncFileRules) => Partial<SyncFileRules>);

export class SynchSettingsStore {
  private saves = Promise.resolve();
  private settings: SynchPluginSettings = DEFAULT_SYNCH_PLUGIN_SETTINGS;

  constructor(
    private readonly pluginDataStore: PluginDataStoreLike,
    private readonly defaultApiBaseUrl = getDefaultApiBaseUrl(),
  ) {}

  initialize(): SynchPluginSettings {
    try {
      this.settings = normalizeSynchPluginSettings(
        this.pluginDataStore.read(SYNCH_SETTINGS_KEY),
        this.defaultApiBaseUrl,
      );
    } catch (error) {
      this.settings = {
        ...DEFAULT_SYNCH_PLUGIN_SETTINGS,
        apiBaseUrl: this.defaultApiBaseUrl,
      };
      throw error;
    }

    return this.settings;
  }

  getSnapshot(): SynchPluginSettings {
    return this.settings;
  }

  // Build each change from the last successful save. A failed write rejects
  // its caller without blocking later changes or making a retry look unchanged.
  private update<K extends keyof SynchPluginSettings>(
    key: K,
    resolve: (current: SynchPluginSettings[K]) => SynchPluginSettings[K],
    onChange?: () => void,
  ): Promise<boolean> {
    const result = this.saves.then(async () => {
      const current = this.settings[key];
      const value = resolve(current);
      if (value === current) return false;
      if (typeof value === "object" && JSON.stringify(value) === JSON.stringify(current)) return false;

      onChange?.();
      const next = { ...this.settings, [key]: value };
      await this.pluginDataStore.save(SYNCH_SETTINGS_KEY, next);
      this.settings = next;
      return true;
    });
    this.saves = result.then(() => {}, () => {});
    return result;
  }

  updateApiBaseUrl(value: string): Promise<boolean> {
    return this.update("apiBaseUrl", () => parseApiBaseUrlInput(value, this.defaultApiBaseUrl));
  }

  updateFileRules(
    changes: FileRuleUpdate,
    configDir = "",
    onChange?: () => void,
  ): Promise<boolean> {
    return this.update(
      "fileRules",
      (current) => {
        const patch = typeof changes === "function" ? changes(current) : changes;
        return normalizeSyncFileRules({ ...current, ...patch }, configDir);
      },
      onChange,
    );
  }

  updateVaultConfigSyncRules(changes: Partial<VaultConfigSyncRules>): Promise<boolean> {
    return this.update("vaultConfigSync", (current) =>
      normalizeVaultConfigSyncRules({ ...current, ...changes }));
  }

  updateSyncEnabled(enabled: boolean): Promise<boolean> {
    return this.update("syncEnabled", () => enabled);
  }

  updateConflictPolicy(value: SyncConflictPolicy): Promise<boolean> {
    return this.update("conflictPolicy", () => normalizeSyncConflictPolicy(value));
  }

  updateSyncIntervalMs(value: number): Promise<boolean> {
    return this.update("syncIntervalMs", () => normalizeSyncIntervalMs(value));
  }

  updateLanguage(value: SynchLanguagePreference): Promise<boolean> {
    return this.update("language", () => normalizeSynchLanguagePreference(value));
  }
}
