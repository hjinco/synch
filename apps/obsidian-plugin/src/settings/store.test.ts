import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
} from "@synch/sync-runtime/rules";
import { describe, expect, it, vi } from "bun:test";

import { SynchPluginDataStore, type PluginDataStoreLike } from "../adapters/plugin-data";
import { createMockPlugin } from "../test-stubs/obsidian";

import type { SynchPluginSettings } from "./schema";
import { SYNCH_SETTINGS_KEY } from "./schema";
import { SynchSettingsStore } from "./store";

function openStore(settings: Partial<SynchPluginSettings>) {
  const pluginDataStore = new MemoryPluginDataStore(settings);
  const store = new SynchSettingsStore(pluginDataStore, "https://default.synch.test");
  store.initialize();
  return { pluginDataStore, store };
}

const customSettings = {
  apiBaseUrl: "https://custom.synch.test",
  syncEnabled: true,
  pendingInitialSync: false,
  fileRules: DEFAULT_SYNC_FILE_RULES,
  vaultConfigSync: DEFAULT_VAULT_CONFIG_SYNC_RULES,
  syncIntervalMs: 0,
  conflictPolicy: "conflict-copy",
} satisfies SynchPluginSettings;

describe("SynchSettingsStore", () => {
  const updates = {
    apiBaseUrl: (store: SynchSettingsStore) => store.updateApiBaseUrl("new.synch.test"),
    fileRules: (store: SynchSettingsStore) =>
      store.updateFileRules({ ...DEFAULT_SYNC_FILE_RULES, includeAudio: false }),
    vaultConfigSync: (store: SynchSettingsStore) =>
      store.updateVaultConfigSyncRules({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
    syncEnabled: (store: SynchSettingsStore) => store.updateSyncEnabled(false),
    pendingInitialSync: (store: SynchSettingsStore) => store.updatePendingInitialSync(true),
    syncActivation: (store: SynchSettingsStore) =>
      store.updateSyncActivation({ syncEnabled: false, pendingInitialSync: true }),
    conflictPolicy: (store: SynchSettingsStore) => store.updateConflictPolicy("prefer-remote"),
    syncIntervalMs: (store: SynchSettingsStore) => store.updateSyncIntervalMs(180_000),
  };

  it.each(Object.entries(updates))("retries %s after a failed save", async (_, update) => {
    const plugin = createMockPlugin();
    plugin.loadData = async () => ({ [SYNCH_SETTINGS_KEY]: customSettings, other: "preserved" });
    const save = vi.fn(async (_data: unknown) => {}).mockRejectedValueOnce(new Error("disk full"));
    plugin.saveData = save;
    const pluginDataStore = new SynchPluginDataStore(plugin);
    await pluginDataStore.initialize();
    const store = new SynchSettingsStore(pluginDataStore);
    const initial = store.initialize();

    await expect(update(store)).rejects.toThrow("disk full");
    expect(store.getSnapshot()).toBe(initial);
    expect(pluginDataStore.read(SYNCH_SETTINGS_KEY)).toEqual(customSettings);
    expect(await update(store)).toBe(true);
    expect(await update(store)).toBe(false);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({
      [SYNCH_SETTINGS_KEY]: store.getSnapshot(),
      other: "preserved",
    });
    expect(new SynchSettingsStore(pluginDataStore).initialize()).toEqual(store.getSnapshot());
  });

  it("serializes changes and excludes a failed update from the next save", async () => {
    const { pluginDataStore, store } = openStore(customSettings);
    const first = Promise.withResolvers<void>();
    const save = vi.spyOn(pluginDataStore, "save").mockImplementationOnce(() => first.promise);
    const failed = store.updateApiBaseUrl("new.synch.test");
    const interval = store.updateSyncIntervalMs(180_000);
    const policy = store.updateConflictPolicy("prefer-remote");
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toEqual(customSettings);
    first.reject(new Error("disk full"));
    await expect(failed).rejects.toThrow("disk full");
    expect(await interval).toBe(true);
    expect(await policy).toBe(true);
    expect(pluginDataStore.read(SYNCH_SETTINGS_KEY)).toEqual({
      ...customSettings,
      syncIntervalMs: 180_000,
      conflictPolicy: "prefer-remote",
    });
  });

  it("merges queued rule edits using the latest saved values", async () => {
    const { store } = openStore(customSettings);
    await Promise.all([
      store.updateFileRules({ includeAudio: false }),
      store.updateFileRules({ includeImages: false }),
      store.updateVaultConfigSyncRules({ enabled: true }),
      store.updateVaultConfigSyncRules({ hotkeys: false }),
    ]);
    expect(store.getSnapshot().fileRules).toMatchObject({
      includeAudio: false,
      includeImages: false,
    });
    expect(store.getSnapshot().vaultConfigSync).toMatchObject({ enabled: true, hotkeys: false });
  });

  it("persists conflict policy changes, preserves other settings, and skips unchanged saves", async () => {
    const pluginDataStore = new MemoryPluginDataStore({ syncIntervalMs: 180_000 });
    const store = new SynchSettingsStore(pluginDataStore);
    const initial = store.initialize();

    expect(await store.updateConflictPolicy("prefer-remote")).toBe(true);
    expect(pluginDataStore.read(SYNCH_SETTINGS_KEY)).toEqual({
      ...initial,
      conflictPolicy: "prefer-remote",
    });
    expect(await store.updateConflictPolicy("prefer-remote")).toBe(false);
    expect(pluginDataStore.saveCount).toBe(1);
    expect(new SynchSettingsStore(pluginDataStore).initialize().conflictPolicy).toBe(
      "prefer-remote",
    );

    expect(await store.updateConflictPolicy("conflict-copy")).toBe(true);
    expect(store.getSnapshot()).toEqual(initial);
  });

  it("preserves file rules when updating the API base URL", async () => {
    const { pluginDataStore, store } = openStore({
      ...customSettings,
      apiBaseUrl: "https://api.synch.test",
      syncEnabled: false,
      fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeImages: false, excludedFolders: ["Archive"] },
    });

    await store.updateApiBaseUrl(" https://custom.synch.test/// ");

    expect(pluginDataStore.read<SynchPluginSettings>(SYNCH_SETTINGS_KEY)).toEqual({
      ...customSettings,
      syncEnabled: false,
      fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeImages: false, excludedFolders: ["Archive"] },
    });
  });

  it("preserves the API base URL when updating file rules", async () => {
    const { pluginDataStore, store } = openStore({
      apiBaseUrl: "https://custom.synch.test",
      syncEnabled: false,
      fileRules: DEFAULT_SYNC_FILE_RULES,
    });

    await store.updateFileRules({
      ...DEFAULT_SYNC_FILE_RULES,
      includeAudio: false,
    });

    expect(pluginDataStore.read<SynchPluginSettings>(SYNCH_SETTINGS_KEY)).toEqual({
      ...customSettings,
      syncEnabled: false,
      fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeAudio: false },
    });
  });

  it("strips the active config folder from included hidden folders", async () => {
    const { pluginDataStore, store } = openStore({
      apiBaseUrl: "https://custom.synch.test",
      syncEnabled: true,
      fileRules: DEFAULT_SYNC_FILE_RULES,
      vaultConfigSync: DEFAULT_VAULT_CONFIG_SYNC_RULES,
    });

    await store.updateFileRules(
      {
        ...DEFAULT_SYNC_FILE_RULES,
        includedHiddenFolders: [".obsidian", ".assets"],
      },
      ".obsidian",
    );

    expect(store.getSnapshot().fileRules.includedHiddenFolders).toEqual([".assets"]);
    const onChange = vi.fn();
    expect(
      await store.updateFileRules(
        {
          ...DEFAULT_SYNC_FILE_RULES,
          includedHiddenFolders: [".assets", ".obsidian"],
        },
        ".obsidian",
        onChange,
      ),
    ).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(pluginDataStore.saveCount).toBe(1);
  });

  it("rejects invalid API base URL updates without saving", async () => {
    const { pluginDataStore, store } = openStore({
      apiBaseUrl: "https://api.synch.test",
      syncEnabled: true,
      fileRules: DEFAULT_SYNC_FILE_RULES,
    });

    await expect(store.updateApiBaseUrl("ftp://api.synch.test")).rejects.toThrow();

    expect(pluginDataStore.saveCount).toBe(0);
    expect(store.getSnapshot().apiBaseUrl).toBe("https://api.synch.test");
  });

  it("adds https when updating the API base URL without a protocol", async () => {
    const { pluginDataStore, store } = openStore({
      apiBaseUrl: "https://api.synch.test",
      syncEnabled: true,
      fileRules: DEFAULT_SYNC_FILE_RULES,
      vaultConfigSync: DEFAULT_VAULT_CONFIG_SYNC_RULES,
    });

    await store.updateApiBaseUrl("custom.synch.test");

    expect(store.getSnapshot().apiBaseUrl).toBe("https://custom.synch.test");
    expect(pluginDataStore.saveCount).toBe(1);
  });

  it("rejects API base URL updates with query strings or fragments", async () => {
    const { pluginDataStore, store } = openStore({
      apiBaseUrl: "https://api.synch.test",
      syncEnabled: true,
      fileRules: DEFAULT_SYNC_FILE_RULES,
    });

    await expect(store.updateApiBaseUrl("https://api.synch.test?env=dev")).rejects.toThrow();
    await expect(store.updateApiBaseUrl("https://api.synch.test#dev")).rejects.toThrow();

    expect(pluginDataStore.saveCount).toBe(0);
    expect(store.getSnapshot().apiBaseUrl).toBe("https://api.synch.test");
  });

  it("preserves other settings when updating sync enabled", async () => {
    const { pluginDataStore, store } = openStore({
      ...customSettings,
      fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeAudio: false },
    });

    await store.updateSyncEnabled(false);

    expect(pluginDataStore.read<SynchPluginSettings>(SYNCH_SETTINGS_KEY)).toEqual({
      ...customSettings,
      syncEnabled: false,
      fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeAudio: false },
    });
  });

  it("does not save unchanged sync enabled state", async () => {
    const { pluginDataStore, store } = openStore({
      apiBaseUrl: "https://custom.synch.test",
      syncEnabled: false,
      fileRules: DEFAULT_SYNC_FILE_RULES,
    });

    await store.updateSyncEnabled(false);

    expect(pluginDataStore.saveCount).toBe(0);
  });

  it("persists sync activation atomically and skips unchanged saves", async () => {
    const { pluginDataStore, store } = openStore({ ...customSettings });

    expect(await store.updateSyncActivation({ syncEnabled: false, pendingInitialSync: true })).toBe(
      true,
    );
    expect(store.getSnapshot()).toMatchObject({ syncEnabled: false, pendingInitialSync: true });
    expect(pluginDataStore.saveCount).toBe(1);

    expect(await store.updateSyncActivation({ syncEnabled: false, pendingInitialSync: true })).toBe(
      false,
    );
    expect(pluginDataStore.saveCount).toBe(1);

    expect(await store.updateSyncActivation({ syncEnabled: true, pendingInitialSync: false })).toBe(
      true,
    );
    expect(store.getSnapshot()).toMatchObject({ syncEnabled: true, pendingInitialSync: false });
    expect(pluginDataStore.saveCount).toBe(2);
  });

  it("persists supported sync intervals and normalizes unsupported values", async () => {
    const { pluginDataStore, store } = openStore({ ...customSettings });

    await store.updateSyncIntervalMs(180_000);
    expect(store.getSnapshot().syncIntervalMs).toBe(180_000);

    await store.updateSyncIntervalMs(42_000);
    expect(store.getSnapshot().syncIntervalMs).toBe(0);
    expect(pluginDataStore.saveCount).toBe(2);
  });
});

class MemoryPluginDataStore implements PluginDataStoreLike {
  saveCount = 0;
  private readonly data: Record<string, unknown>;

  constructor(settings: Partial<SynchPluginSettings>) {
    this.data = {
      [SYNCH_SETTINGS_KEY]: settings,
    };
  }

  async initialize(): Promise<void> {}

  read<T = unknown>(key: string): T | undefined {
    return this.data[key] as T | undefined;
  }

  async save(key: string, value: unknown): Promise<void> {
    this.saveCount += 1;
    this.data[key] = value;
  }
}
