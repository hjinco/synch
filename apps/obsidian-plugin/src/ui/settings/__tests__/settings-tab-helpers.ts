import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
} from "@synch/sync-runtime/rules";
import {
  App,
  Setting,
  type SettingControl,
  type SettingDefinitionItem,
  type SettingGroup,
} from "obsidian";
import { createMockPlugin } from "../../../test-stubs/obsidian";
import { vi } from "bun:test";

import { getStorageDisplayState as resolveStorageDisplayState } from "../../../adapters/storage-warning";
import type { SynchDeletedFile } from "../../contracts";

import type { SynchSettingsController } from "../controller";
import { SynchSettingTab } from "../settings-tab";

/**
 * Test stand-in for Obsidian's declarative settings renderer (>= 1.13, the
 * plugin's minAppVersion): walks getSettingDefinitions() and materializes
 * each user-visible row with the obsidian test stubs — group headings become
 * heading rows, `render` callbacks populate the provided row, and `control`
 * definitions bind to get/setControlValue. update() re-renders, mirroring
 * the framework's refresh behavior for an open settings tab.
 */
export class DeclarativeTestSettingTab extends SynchSettingTab {
  open(): void {
    this.renderItems(this.getSettingDefinitions());
  }

  update(): void {
    this.open();
  }

  private renderItems(items: SettingDefinitionItem[]): void {
    for (const record of items) {
      if (isHidden(record.visible)) {
        continue;
      }
      if (!("name" in record)) {
        if (record.heading) {
          new Setting(this.containerEl).setName(record.heading).setHeading();
        }
        this.renderItems(record.items ?? []);
        continue;
      }
      const render = "render" in record ? record.render : undefined;
      const control = "control" in record ? record.control : undefined;
      if (!record.name && !render && !control) {
        continue;
      }

      const setting = new Setting(this.containerEl).setName(record.name);
      if (record.desc !== undefined) {
        setting.setDesc(record.desc);
      }
      if (render) {
        render(setting, {} as SettingGroup);
        continue;
      }
      if (control) {
        this.bindControl(setting, control);
      }
    }
  }

  private bindControl(setting: Setting, control: SettingControl): void {
    const value = this.getControlValue(control.key);
    if (control.type === "toggle") {
      setting.addToggle((toggle) =>
        toggle.setValue(value === true).onChange((next) => this.setControlValue(control.key, next)),
      );
      return;
    }
    if (control.type === "dropdown") {
      setting.addDropdown((dropdown) => {
        for (const [optionValue, label] of Object.entries(control.options)) {
          dropdown.addOption(optionValue, label);
        }
        dropdown
          .setValue(String(value))
          .onChange((next) => this.setControlValue(control.key, next));
      });
    }
  }
}

function isHidden(visible: boolean | (() => boolean) | undefined): boolean {
  return (typeof visible === "function" ? visible() : visible) === false;
}

export function createSettingsTab(
  overrides: Partial<SynchSettingsController> = {},
): DeclarativeTestSettingTab {
  const controller: SynchSettingsController = {
    getAuthReadiness: () => ({ state: "anonymous" }),
    retryConnection: vi.fn(async () => {}),
    ensureAuthDisplayName: vi.fn(async () => {}),
    getAuthStatusLabel: () => "Not signed in.",
    getSyncState: () => "not_ready",
    getSyncPercent: () => 0,
    getSyncProgress: () => ({ completedEntries: 0, totalEntries: 0 }),
    getSyncLogs: () => ({ count: 0, text: "Synch sync diagnostics", records: [] }),
    clearSyncLogs: vi.fn(() => {}),
    subscribeSyncLogs: () => () => {},
    listBlockedSyncFiles: vi.fn(async () => []),
    isSyncEnabled: () => true,
    isPendingInitialSync: () => false,
    hasUnsavedPause: () => false,
    setSyncEnabled: vi.fn(async () => {}),
    getConflictPolicy: () => "conflict-copy",
    setConflictPolicy: vi.fn(async () => {}),
    getSyncIntervalMs: () => 0,
    setSyncIntervalMs: vi.fn(async () => {}),
    syncNow: vi.fn(async () => {}),
    getCommunityPluginUpdateStatus: () => ({
      state: "up_to_date",
      currentVersion: "0.0.1",
      latestVersion: "0.0.1",
    }),
    ensureCommunityPluginUpdateCheck: vi.fn(async () => {}),
    retryCommunityPluginUpdateCheck: vi.fn(async () => {}),
    getServerCompatibilityStatus: () => ({ state: "idle" }),
    getOrganizationRole: () => "owner",
    isOrganizationRoleApiUnavailable: () => false,
    ensureVaultSettings: vi.fn(async () => {}),
    getSubscriptionStatus: () => ({ state: "idle" }),
    ensureSubscriptionStatusCheck: vi.fn(async () => {}),
    retrySubscriptionStatusCheck: vi.fn(async () => {}),
    openBillingManagementPage: vi.fn(() => {}),
    openUpgradePage: vi.fn(() => {}),
    getStorageStatus: () => null,
    getStorageDisplayState: () =>
      resolveStorageDisplayState(overrides.getStorageStatus?.() ?? null, false),
    watchStorageStatus: vi.fn(),
    unwatchStorageStatus: vi.fn(),
    getRemoteVaultName: () => null,
    getRemoteVaultStatusLabel: () => "No vault connected.",
    getApiBaseUrl: () => "https://api.synch.run",
    hasAuthenticatedSession: () => false,
    isDeviceLoginInProgress: () => false,
    hasConnectedRemoteVault: () => false,
    beginDeviceLogin: vi.fn(async () => {}),
    cancelDeviceLogin: vi.fn(() => {}),
    signOutDevice: vi.fn(async () => {}),
    createRemoteVaultFromPrompt: vi.fn(async () => {}),
    connectRemoteVaultFromPrompt: vi.fn(async () => {}),
    openVaultSharing: vi.fn(async () => {}),
    openExportDeviceSetup: vi.fn(async () => {}),
    openImportSetupUri: vi.fn(async () => {}),
    changeVaultPassword: vi.fn(async () => {}),
    openRemoteVaultManagementPage: vi.fn(() => {}),
    disconnectRemoteVault: vi.fn(async () => {}),
    updateApiBaseUrl: vi.fn(async () => {}),
    getSyncFileRules: () => ({
      ...DEFAULT_SYNC_FILE_RULES,
      excludedFolders: [...DEFAULT_SYNC_FILE_RULES.excludedFolders],
      excludedPatterns: [...DEFAULT_SYNC_FILE_RULES.excludedPatterns],
    }),
    getVaultConfigSyncRules: () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
    updateSyncFileRule: vi.fn(async () => {}),
    updateVaultConfigSyncRule: vi.fn(async () => {}),
    updateExcludedFolders: vi.fn(async () => {}),
    listSelectableExcludedFolderPaths: () => [],
    updateExcludedPatterns: vi.fn(async () => {}),
    listVaultFilePaths: () => [],
    updateIncludedHiddenFolders: vi.fn(async () => {}),
    listSelectableIncludedHiddenFolderPaths: vi.fn(async () => []),
    openConflictPane: vi.fn(async () => {}),
    openVersionHistoryPane: vi.fn(async () => {}),
    getConflictCount: () => 0,
    listDeletedFiles: vi.fn(async () => ({ files: [], hasMore: false, nextBefore: null })),
    previewDeletedFile: vi.fn(async () => ({
      status: "unavailable" as const,
      path: "deleted.md",
      reason: null,
      capturedAt: null,
      message: "This version has no previewable content.",
    })),
    restoreDeletedFiles: vi.fn(async (files: SynchDeletedFile[]) => ({
      restored: files.length,
      failures: [],
    })),
    purgeDeletedFiles: vi.fn(async (files: SynchDeletedFile[]) => ({
      purged: files.length,
      failures: [],
    })),
    ...overrides,
  };

  return new DeclarativeTestSettingTab(new App(), createMockPlugin(), controller);
}

export async function nextTask(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

export function openSettingsTab(overrides: Partial<SynchSettingsController> = {}) {
  const tab = createSettingsTab(overrides);
  tab.open();
  return tab;
}

export function createConnectedSettingsTab(overrides: Partial<SynchSettingsController> = {}) {
  return createSettingsTab({
    hasAuthenticatedSession: () => true,
    hasConnectedRemoteVault: () => true,
    ...overrides,
  });
}

export function openConnectedSettingsTab(overrides: Partial<SynchSettingsController> = {}) {
  const tab = createConnectedSettingsTab(overrides);
  tab.open();
  return tab;
}
