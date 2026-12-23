import type { SyncDiagnosticRecord } from "@synch/sync-runtime/diagnostics";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";

import {
  buttonTexts,
  dispatchCreatedElementEvent,
  findButton,
  findLatestButton,
  getButtonComponents,
  getCreatedElements,
  getDropdownComponents,
  getExtraButtonComponents,
  getNotices,
  getOpenModals,
  getProgressBarComponents,
  getSettingClasses,
  getSettingDescriptions,
  getSettingNames,
  getToggleComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import type { SynchSettingsController } from "./controller";
import type { SynchSyncState } from "../contracts";

import {
  openSettingsTab,
  openConnectedSettingsTab,
  nextTask,
} from "./__tests__/settings-tab-helpers";

function openStorageSettings(storage: ReturnType<SynchSettingsController["getStorageStatus"]>) {
  openConnectedSettingsTab({
    getSyncState: () => "up_to_date",
    getSyncPercent: () => 100,
    getSyncProgress: () => ({ completedEntries: 12, totalEntries: 12 }),
    getStorageStatus: () => storage,
  });
}

describe("SynchSettingTab sync status", () => {
  beforeEach(resetObsidianMocks);

  it("does not show a sync progress bar after sign-in", () => {
    openConnectedSettingsTab({
      getSyncPercent: () => 0,
      getSyncProgress: () => ({ completedEntries: 0, totalEntries: 0 }),
    });

    expect(getProgressBarComponents().map(({ value }) => value)).toEqual([0]);
  });

  it("prompts users to create or connect a remote vault before showing sync progress", () => {
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => false,
      getSyncState: () => "syncing",
      getSyncPercent: () => 37,
      getSyncProgress: () => ({ completedEntries: 42, totalEntries: 113 }),
      getStorageStatus: () => ({ storageUsedBytes: 24_300_000, storageLimitBytes: 50_000_000 }),
    });

    expect(getSettingNames()).toContain(t("sync.label"));
    expect(getSettingNames()).not.toContain(t("vault.setting"));
    expect(getSettingNames()).not.toContain(t("storage.label"));
    expect(getSettingDescriptions()[0]).toBe(t("sync.connectRemoteVault"));
    expect(buttonTexts()).toContain(t("vault.create"));
    expect(buttonTexts()).toContain(t("vault.connect"));
    expect(getProgressBarComponents()).toEqual([]);
    expect(getExtraButtonComponents()).toEqual([]);
  });

  it.each([
    ["creating", "createRemoteVaultFromPrompt", "vault.create"],
    ["connecting", "connectRemoteVaultFromPrompt", "vault.connect"],
  ] as const)(
    "refreshes settings after %s a vault from the sync section",
    async (_, method, label) => {
      let hasConnectedRemoteVault = false;
      const connectVault = vi.fn(async () => {
        hasConnectedRemoteVault = true;
      });
      openSettingsTab({
        hasAuthenticatedSession: () => true,
        hasConnectedRemoteVault: () => hasConnectedRemoteVault,
        [method]: connectVault,
      });

      await findButton(t(label))?.click();

      expect(connectVault).toHaveBeenCalledTimes(1);
      expect(getSettingNames()).not.toContain(t("vault.setting"));
      expect(buttonTexts()).toContain(t("sync.disconnect"));
    },
  );

  it("places authentication below sync after sign-in", () => {
    openSettingsTab({ hasAuthenticatedSession: () => true, isDeviceLoginInProgress: () => false });

    expect(getSettingNames()).toEqual([
      t("sync.label"),
      t("server.heading"),
      t("subscription.label"),
      t("authentication"),
      t("diagnostics.groupHeading"),
      t("diagnostics.header"),
    ]);
  });

  it("shows sync progress when entries are syncing", () => {
    openConnectedSettingsTab({
      getSyncState: () => "syncing",
      getSyncPercent: () => 37,
      getSyncProgress: () => ({ completedEntries: 42, totalEntries: 113 }),
    });

    expect(getSettingDescriptions()[0]).toBe(`${t("sync.state.syncing")} 37% - 42 / 113`);
    expect(getProgressBarComponents().map(({ value }) => value)).toEqual([0]);
    expect(getSyncSpinnerElements()).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({
          "aria-hidden": "true",
          "data-icon": "loader-circle",
        }),
      }),
    ]);
  });

  it("shows a spinner while sync is reconnecting", () => {
    openConnectedSettingsTab({ getSyncState: () => "reconnecting" });

    expect(getSyncSpinnerElements()).toHaveLength(1);
    expect(getSyncSpinnerElements()[0]?.attributes["data-icon"]).toBe("loader-circle");
  });

  it("shows a spinner while checking for changes", () => {
    openConnectedSettingsTab({
      getSyncState: () => "reconciling",
      getSyncPercent: () => 100,
      getSyncProgress: () => ({ completedEntries: 42, totalEntries: 42 }),
    });

    expect(getSettingDescriptions()[0]).toBe(t("sync.state.reconciling"));
    expect(getSyncSpinnerElements()).toHaveLength(1);
  });

  it("refreshes sync progress without rerendering the settings tab", () => {
    let syncState: SynchSyncState = "syncing";
    let completedEntries = 42;
    const tab = openConnectedSettingsTab({
      getSyncState: () => syncState,
      getSyncProgress: () => ({ completedEntries, totalEntries: 100 }),
    });

    const settingNamesAfterDisplay = getSettingNames();
    expect(getSyncSpinnerElements()).toHaveLength(1);

    completedEntries = 57;
    tab.handleUiEvent({ type: "sync-status-changed" });

    expect(getSettingNames()).toEqual(settingNamesAfterDisplay);
    expect(getSyncSpinnerElements()).toHaveLength(1);

    syncState = "up_to_date";
    tab.handleUiEvent({ type: "sync-status-changed" });

    expect(getSettingNames()).toEqual(settingNamesAfterDisplay);
    expect(getSyncSpinnerElements()).toHaveLength(0);
  });

  it("refreshes storage status without rerendering the settings tab", () => {
    let storageStatus: ReturnType<SynchSettingsController["getStorageStatus"]> = {
      storageUsedBytes: 10,
      storageLimitBytes: 100,
    };
    const tab = openConnectedSettingsTab({ getStorageStatus: () => storageStatus });

    const settingNamesAfterDisplay = getSettingNames();
    expect(getProgressBarComponents()).toHaveLength(1);
    expect(getProgressBarComponents()[0]?.value).toBe(10);

    storageStatus = {
      storageUsedBytes: 95,
      storageLimitBytes: 100,
    };
    tab.handleUiEvent({ type: "storage-status-changed" });

    expect(getSettingNames()).toEqual(settingNamesAfterDisplay);
    expect(getProgressBarComponents()).toHaveLength(1);
    expect(getProgressBarComponents()[0]?.value).toBe(95);
    expect(getSettingClasses()[1]).toContain("synch-storage-warning");
  });

  it("shows a stop button while sync is enabled", async () => {
    const setSyncEnabled = vi.fn(async () => {});
    openConnectedSettingsTab({ getSyncState: () => "syncing", setSyncEnabled });

    expect(getButtonComponents()[0]?.text).toBe(t("sync.stop"));
    await getButtonComponents()[0]?.click();
    expect(setSyncEnabled).toHaveBeenCalledWith(false);
    expect(getExtraButtonComponents()).toEqual([]);
  });

  it("offers conflict policies and persists changes through the controller", async () => {
    const setConflictPolicy = vi.fn(async () => {});
    const tab = openConnectedSettingsTab({
      getConflictPolicy: () => "prefer-remote",
      setConflictPolicy,
    });

    expect(getSettingNames()).toContain(t("sync.conflictPolicy"));
    const dropdown = getDropdownComponents().find((control) =>
      control.options.has("prefer-remote"),
    );
    expect(dropdown?.value).toBe("prefer-remote");
    expect([...(dropdown?.options.entries() ?? [])]).toEqual([
      ["conflict-copy", t("sync.conflictPolicyCopy")],
      ["prefer-remote", t("sync.conflictPolicyRemote")],
    ]);
    await dropdown?.change("conflict-copy");
    expect(setConflictPolicy).toHaveBeenCalledWith("conflict-copy");
    await tab.setControlValue("conflictPolicy", "invalid");
    expect(setConflictPolicy).toHaveBeenLastCalledWith("conflict-copy");
  });

  it("shows sync diagnostics after the sync frequency section", async () => {
    const setSyncIntervalMs = vi.fn(async () => {});
    openConnectedSettingsTab({ getSyncIntervalMs: () => 180_000, setSyncIntervalMs });

    expect(getSettingNames().slice(-4)).toEqual([
      t("sync.frequency"),
      t("sync.conflictPolicy"),
      t("diagnostics.groupHeading"),
      t("diagnostics.header"),
    ]);
    expect(buttonTexts().at(-1)).toBe(t("diagnostics.open"));
    const dropdown = getDropdownComponents().find((control) => control.options.has("180000"));
    expect(dropdown?.value).toBe("180000");
    expect([...(dropdown?.options.entries() ?? [])]).toContainEqual([
      "0",
      t("sync.frequencyRealtime"),
    ]);
    await dropdown?.change("300000");
    expect(setSyncIntervalMs).toHaveBeenCalledWith(300_000);
  });

  it("opens, copies, and clears the current sync diagnostics from the log setting", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let logText = "Synch sync diagnostics\nentry";
    let logRecords: SyncDiagnosticRecord[] = [
      {
        timestamp: "2026-12-20T14:21:35.000Z",
        level: "info",
        event: "session_started",
        details: { pluginVersion: "0.8.2" },
      },
    ];
    const logListeners = new Set<() => void>();
    const notifyLogChanged = () => {
      for (const listener of logListeners) listener();
    };
    const clearSyncLogs = vi.fn(() => {
      logRecords = [];
      logText = "Synch sync diagnostics";
      notifyLogChanged();
    });
    const getSyncLogs = vi.fn(() => ({
      count: logRecords.length,
      text: logText,
      records: logRecords.slice(),
    }));
    openConnectedSettingsTab({
      getSyncLogs,
      clearSyncLogs,
      subscribeSyncLogs: (listener) => {
        logListeners.add(listener);
        return () => {
          logListeners.delete(listener);
        };
      },
    });
    expect(getSyncLogs).not.toHaveBeenCalled();

    const openButton = findButton(t("diagnostics.open"));
    await openButton?.click();

    expect(getCreatedElements().map((element) => element.text)).not.toContain(
      "Warning: Logs include file names and vault-relative folder paths. Review them before sharing. File contents, keys, and tokens are not included.",
    );
    logText = "Synch sync diagnostics\nentry\nfile_sync_completed";
    logRecords = [
      ...logRecords,
      {
        timestamp: "2026-12-20T14:22:08.000Z",
        level: "info" as const,
        event: "file_sync_completed",
        details: { direction: "upload", operation: "upsert", path: "Notes/Today.md" },
      },
    ];
    for (let i = 0; i < 10; i++) notifyLogChanged();
    expect(getSyncLogs).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    expect(getCreatedElements().map((element) => element.text)).toContain("file_sync_completed");
    expect(getCreatedElements().map((element) => element.text)).toContain("Notes/Today.md");
    expect(getSyncLogs).toHaveBeenCalledTimes(2);
    const copyButton = findButton(t("diagnostics.copy"));
    await copyButton?.click();

    expect(writeText).toHaveBeenCalledWith(logText);
    expect(getNotices()).toContainEqual({
      message: t("diagnostics.copied"),
      timeout: undefined,
    });

    const clearButton = findButton(t("diagnostics.clear"));
    await clearButton?.click();
    expect(clearSyncLogs).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    expect(getCreatedElements().map((element) => element.text)).toContain(t("diagnostics.empty"));
    expect(getNotices()).toContainEqual({
      message: t("diagnostics.cleared"),
      timeout: undefined,
    });
    vi.unstubAllGlobals();
  });

  it("runs a manual sync from the sync status row", async () => {
    const syncNow = vi.fn(async () => {});
    openConnectedSettingsTab({ getSyncIntervalMs: () => 180_000, syncNow });

    await findButton(t("sync.now"))?.click();
    expect(syncNow).toHaveBeenCalledTimes(1);
  });

  it("keeps manual sync available while realtime sync is selected", async () => {
    const syncNow = vi.fn(async () => {});
    openConnectedSettingsTab({ getSyncIntervalMs: () => 0, syncNow });

    const syncNowButton = findButton(t("sync.now"));
    expect(syncNowButton).toBeDefined();
    expect(syncNowButton?.disabled).toBe(false);
    await syncNowButton?.click();
    expect(syncNow).toHaveBeenCalledTimes(1);
  });

  it("disables manual sync in Settings while sync is paused", async () => {
    const syncNow = vi.fn(async () => {});
    openConnectedSettingsTab({
      getSyncIntervalMs: () => 0,
      isSyncEnabled: () => false,
      getSyncState: () => "paused",
      syncNow,
    });

    const syncNowButton = findButton(t("sync.now"));
    expect(syncNowButton?.disabled).toBe(true);
    await syncNowButton?.click();
    expect(syncNow).not.toHaveBeenCalled();
  });

  it("shows an accessible warning button and visually hidden status text for incompatible paths", async () => {
    openConnectedSettingsTab({
      getSyncState: () => "up_to_date",
      getSyncPercent: () => 99,
      getSyncProgress: () => ({ completedEntries: 4000, totalEntries: 4001 }),
      listBlockedSyncFiles: vi.fn<SynchSettingsController["listBlockedSyncFiles"]>(async () => [
        {
          path: "notes/a:b.md",
          reason: "incompatible_path",
        },
      ]),
    });
    await nextTask();

    const expectedMessage = t("sync.incompatiblePathBlockedCount", { count: 1 });
    expect(getSettingDescriptions()[0]).toBe(`${t("sync.state.up_to_date")} 99% - 4000 / 4001`);
    expect(getBlockedFileWarningElements()).toEqual([
      expect.objectContaining({
        tag: "button",
        attributes: expect.objectContaining({
          type: "button",
          "aria-label": expectedMessage,
          "data-tooltip": expectedMessage,
          "data-tooltip-delay": "1",
          "data-tooltip-placement": "right",
        }),
      }),
    ]);
    expect(getBlockedFileWarningElements()[0]?.attributes["aria-hidden"]).toBeUndefined();
    expect(getBlockedFileWarningGlyphElements()).toEqual([
      expect.objectContaining({
        tag: "span",
        attributes: expect.objectContaining({
          "aria-hidden": "true",
          "data-icon": "triangle-alert",
        }),
      }),
    ]);
    expect(getBlockedFileWarningStatusTextElements()).toEqual([
      expect.objectContaining({
        tag: "span",
        text: ` ${expectedMessage}`,
      }),
    ]);

    dispatchCreatedElementEvent(
      (element) => element.classes.includes("synch-sync-blocked-file-warning-icon"),
      { type: "keydown", key: "Enter", preventDefault() {}, stopPropagation() {} },
    );
    expect(getNotices()).toContainEqual({
      message: expectedMessage,
      timeout: undefined,
    });
  });

  it("refreshes the path warning without rerendering the settings tab", async () => {
    let blockedFiles: Awaited<ReturnType<SynchSettingsController["listBlockedSyncFiles"]>> = [];
    const tab = openConnectedSettingsTab({
      getSyncState: () => "up_to_date",
      listBlockedSyncFiles: vi.fn(async () => blockedFiles),
    });
    await nextTask();

    expect(getBlockedFileWarningElements()).toEqual([]);
    expect(getBlockedFileWarningGlyphElements()).toEqual([]);
    expect(getBlockedFileWarningStatusTextElements()).toEqual([]);
    const settingNamesAfterDisplay = getSettingNames();
    const settingDescriptionsAfterDisplay = getSettingDescriptions();

    blockedFiles = [
      {
        path: "a:b.md",
        reason: "incompatible_path",
      },
    ];
    tab.refreshBlockedFileWarning();
    await nextTask();

    expect(getSettingNames()).toEqual(settingNamesAfterDisplay);
    expect(getBlockedFileWarningElements()).toEqual([
      expect.objectContaining({
        tag: "button",
        attributes: expect.objectContaining({
          type: "button",
          "aria-label": t("sync.incompatiblePathBlockedCount", { count: 1 }),
          "data-tooltip": t("sync.incompatiblePathBlockedCount", { count: 1 }),
        }),
      }),
    ]);
    expect(getBlockedFileWarningGlyphElements()).toHaveLength(1);
    expect(getBlockedFileWarningStatusTextElements()).toHaveLength(1);
    tab.handleUiEvent({ type: "sync-status-changed" });

    expect(getSettingNames()).toEqual(settingNamesAfterDisplay);
    expect(getSettingDescriptions()).toEqual(settingDescriptionsAfterDisplay);
    expect(getBlockedFileWarningElements()).toHaveLength(1);

    blockedFiles = [];
    tab.refreshBlockedFileWarning();
    await nextTask();

    expect(getSettingNames()).toEqual(settingNamesAfterDisplay);
    expect(getBlockedFileWarningElements()).toEqual([]);
    expect(getBlockedFileWarningGlyphElements()).toEqual([]);
    expect(getBlockedFileWarningStatusTextElements()).toEqual([]);
  });

  it("shows a start button while sync is disabled", async () => {
    const setSyncEnabled = vi.fn(async () => {});
    openConnectedSettingsTab({
      getSyncState: () => "paused",
      getSyncProgress: () => ({ completedEntries: 12, totalEntries: 12 }),
      isSyncEnabled: () => false,
      setSyncEnabled,
    });

    expect(getButtonComponents()[0]?.text).toBe(t("sync.start"));
    expect(getSettingDescriptions()[0]).toBe(`${t("sync.state.paused")} - 12 / 12`);
    await getButtonComponents()[0]?.click();
    expect(setSyncEnabled).toHaveBeenCalledWith(true);
    expect(getExtraButtonComponents()).toEqual([]);
  });

  it("shows the setup-ready banner, primary Start sync CTA, and editable rules before initial sync", async () => {
    const setSyncEnabled = vi.fn(async () => {});
    openConnectedSettingsTab({
      getSyncState: () => "paused",
      isSyncEnabled: () => false,
      isPendingInitialSync: () => true,
      getRemoteVaultName: () => "Personal Notes",
      setSyncEnabled,
    });

    expect(getSettingClasses()[0]).toContain("synch-initial-sync-banner");
    expect(
      getCreatedElements().some((element) => element.text === t("sync.initialSyncBanner")),
    ).toBe(true);
    expect(getSettingNames()).toContain(t("sync.label"));
    expect(getSettingNames()).toContain(t("fileSync.header"));
    expect(getSettingNames()).toContain(t("excluded.header"));
    expect(getSettingNames()).toContain(t("hiddenFolders.header"));
    expect(getSettingNames()).toContain(t("configSync.header"));
    expect(getSettingNames()).toContain(t("sync.frequency"));
    expect(getSettingNames()).toContain(t("sync.conflictPolicy"));

    expect(getSettingDescriptions()[1]).toBe(
      t("sync.pausedBeforeInitialSyncNamed", { name: "Personal Notes" }),
    );
    const disconnectBtn = findButton(t("sync.disconnect"));
    const startBtn = findButton(t("sync.start"));
    expect(disconnectBtn).toBeDefined();
    expect(startBtn).toBeDefined();
    expect(startBtn?.buttonEl.classes).toContain("mod-cta");

    await startBtn?.click();
    expect(setSyncEnabled).toHaveBeenCalledWith(true);
  });

  it("shows a fallback paused-before-initial-sync description when the vault name is not yet loaded", () => {
    openConnectedSettingsTab({
      getSyncState: () => "paused",
      isSyncEnabled: () => false,
      isPendingInitialSync: () => true,
      getRemoteVaultName: () => null,
    });

    expect(getSettingDescriptions()[1]).toBe(t("sync.pausedBeforeInitialSync"));
  });

  it("can retry saving a pause without starting sync", async () => {
    const setSyncEnabled = vi
      .fn(async (_enabled: boolean) => {})
      .mockRejectedValueOnce(new Error("disk full"));
    openConnectedSettingsTab({
      getSyncState: () => "paused",
      isSyncEnabled: () => false,
      hasUnsavedPause: () => true,
      setSyncEnabled,
    });
    const retry = findButton(t("sync.retryPauseSave"));
    await retry?.click();
    expect(getNotices().map((notice) => notice.message)).toContain(t("sync.pauseSaveFailed"));
    await retry?.click();
    expect(setSyncEnabled.mock.calls).toEqual([[false], [false]]);
    expect(buttonTexts()).toContain(t("sync.start"));
  });

  it("does not show a spinner while sync is offline", () => {
    openConnectedSettingsTab({ getSyncState: () => "offline" });

    expect(getSyncSpinnerElements()).toEqual([]);
    expect(getExtraButtonComponents()).toEqual([]);
  });

  it("shows remote storage usage below the sync status when available", () => {
    openStorageSettings({ storageUsedBytes: 24_300_000, storageLimitBytes: 50_000_000 });

    expect(getSettingNames().slice(0, 2)).toEqual([t("sync.label"), t("storage.label")]);
    expect(getSettingDescriptions()[0]).toBe(`${t("sync.state.up_to_date")} 100% - 12 / 12`);
    expect(getSettingDescriptions()[1]).toBe("24.3 MB / 50 MB (49%)");
    expect(getProgressBarComponents().map(({ value }) => value)).toEqual([49]);
    expect(getSettingClasses()[2]).not.toContain("synch-storage-warning");
  });

  it("does not warn below the 80 percent approaching threshold", () => {
    openStorageSettings({ storageUsedBytes: 79, storageLimitBytes: 100 });

    expect(getSettingDescriptions()[1]).toBe("79 B / 100 B (79%)");
    expect(getProgressBarComponents()[0]?.value).toBe(79);
    expect(getSettingClasses()[1]).not.toContain("synch-storage-approaching");
    expect(getSettingClasses()[1]).not.toContain("synch-storage-warning");
    expect(buttonTexts()).not.toContain(t("storage.deletedFiles"));
  });

  it("shows an approaching warning with inline Upgrade and Deleted files actions at 80 percent", async () => {
    const openUpgradePage = vi.fn();
    openConnectedSettingsTab({
      getStorageStatus: () => ({ storageUsedBytes: 24_000_000, storageLimitBytes: 30_000_000 }),
      openUpgradePage,
    });

    expect(getSettingDescriptions()[1]).toBe(
      t("storage.approaching", { usage: "24 MB / 30 MB (80%)" }),
    );
    expect(getProgressBarComponents()[0]?.value).toBe(80);
    expect(getSettingClasses()[1]).toContain("synch-storage-approaching");
    expect(getSettingClasses()[1]).not.toContain("synch-storage-warning");
    const upgradeButton = findButton(t("subscription.upgrade"));
    expect(upgradeButton?.cta).toBe(true);
    expect(findButton(t("storage.deletedFiles"))).toBeDefined();
    expect(findButton(t("storage.resumeSync"))).toBeUndefined();

    await upgradeButton?.click();
    expect(openUpgradePage).toHaveBeenCalledTimes(1);
  });

  it("warns when remote storage is at least 95 percent full", () => {
    openStorageSettings({ storageUsedBytes: 95, storageLimitBytes: 100 });

    const warningDescription = getSettingDescriptions()[1];
    expect(warningDescription).toBe(t("storage.warning", { usage: "95 B / 100 B (95%)" }));
    expect(warningDescription).toContain("95 B / 100 B (95%)");
    expect(getProgressBarComponents()[0]?.value).toBe(95);
    expect(getSettingClasses()[1]).toContain("synch-storage-warning");
    expect(getSettingClasses()[1]).not.toContain("synch-storage-approaching");
  });

  it("keeps exact usage visible and renders inline recovery controls when over quota", () => {
    openConnectedSettingsTab({
      getOrganizationRole: () => "admin",
      isSyncEnabled: () => false,
      getStorageStatus: () => ({ storageUsedBytes: 30_400_000, storageLimitBytes: 30_000_000 }),
    });

    expect(getSettingDescriptions()[1]).toBe(
      t("storage.needsMoreWithUsage", { usage: "30.4 MB / 30 MB (101%)" }),
    );
    expect(getProgressBarComponents()[0]?.value).toBe(100);
    expect(getSettingClasses()[1]).toContain("synch-storage-needs-more");
    expect(getSettingClasses()[1]).not.toContain("synch-storage-warning");
    expect(findButton(t("subscription.upgrade"))?.cta).toBe(true);
    expect(findButton(t("storage.deletedFiles"))).toBeDefined();
    expect(findButton(t("storage.resumeSync"))?.disabled).toBe(true);
  });

  it("refreshes storage status after purging deleted files and activates Resume sync below limit", async () => {
    let storageStatus = { storageUsedBytes: 30_400_000, storageLimitBytes: 30_000_000 };
    const watchStorageStatus = vi.fn();
    const setSyncEnabled = vi.fn(async () => {});
    const deletedFile = {
      entryId: "entry-1",
      path: "large.pdf",
      revision: 2,
      deletedAt: 1_700_000_000_000,
    };
    const purgeDeletedFiles = vi.fn(async () => {
      storageStatus = { storageUsedBytes: 24_000_000, storageLimitBytes: 30_000_000 };
      return { purged: 1, failures: [] };
    });

    openConnectedSettingsTab({
      isSyncEnabled: () => false,
      getStorageStatus: () => storageStatus,
      getStorageDisplayState: () => "needs_more_storage",
      watchStorageStatus,
      setSyncEnabled,
      listDeletedFiles: vi.fn(async () => ({
        files: [deletedFile],
        hasMore: false,
        nextBefore: null,
      })),
      purgeDeletedFiles,
    });

    expect(findLatestButton(t("storage.resumeSync"))?.disabled).toBe(true);

    await findLatestButton(t("storage.deletedFiles"))?.click();
    await nextTask();
    expect(getOpenModals()).toHaveLength(1);

    await getToggleComponents().at(-1)?.change(true);
    const purgePromise = findLatestButton(t("deleted.purgeSelectedCount", { count: 1 }))?.click();
    await nextTask();
    await findLatestButton(t("deleted.purgeSelected"))?.click();
    await purgePromise;
    await nextTask();

    expect(purgeDeletedFiles).toHaveBeenCalledWith([deletedFile]);
    expect(watchStorageStatus).toHaveBeenCalledTimes(1);
    expect(getSettingDescriptions()).toContain(
      t("storage.needsMoreWithUsage", { usage: "24 MB / 30 MB (80%)" }),
    );

    const resumeButton = findLatestButton(t("storage.resumeSync"));
    expect(resumeButton?.disabled).toBe(false);
    await resumeButton?.click();
    expect(setSyncEnabled).toHaveBeenCalledWith(true);
  });

  it("shows exact usage and Deleted files without billing buttons on self-hosted servers", () => {
    openConnectedSettingsTab({
      getApiBaseUrl: () => "https://self-hosted.example.com",
      getStorageStatus: () => ({ storageUsedBytes: 30_400_000, storageLimitBytes: 30_000_000 }),
    });

    expect(getSettingDescriptions()[1]).toBe(
      t("storage.needsMoreWithUsage", { usage: "30.4 MB / 30 MB (101%)" }),
    );
    expect(findButton(t("subscription.upgrade"))).toBeUndefined();
    expect(findButton(t("storage.deletedFiles"))).toBeDefined();
    expect(findButton(t("storage.resumeSync"))?.disabled).toBe(true);
  });

  it("shows exact usage, Deleted files, and an admin upgrade note for non-billing members", () => {
    openConnectedSettingsTab({
      getOrganizationRole: () => "member",
      getStorageStatus: () => ({ storageUsedBytes: 30_400_000, storageLimitBytes: 30_000_000 }),
    });

    expect(getSettingDescriptions()[1]).toBe(
      `${t("storage.needsMoreWithUsage", { usage: "30.4 MB / 30 MB (101%)" })} ${t("storage.askAdminToUpgrade")}`,
    );
    expect(findButton(t("subscription.upgrade"))).toBeUndefined();
    expect(findButton(t("storage.deletedFiles"))).toBeDefined();
    expect(findButton(t("storage.resumeSync"))?.disabled).toBe(true);
  });

  it("shows inline recovery controls when storage is near limit or needs more storage", async () => {
    const openUpgradePage = vi.fn(() => {});
    const listDeletedFiles = vi.fn(async () => ({ files: [], hasMore: false, nextBefore: null }));
    openConnectedSettingsTab({
      getStorageStatus: () => ({ storageUsedBytes: 100, storageLimitBytes: 100 }),
      getStorageDisplayState: () => "needs_more_storage",
      getApiBaseUrl: () => "https://api.synch.run",
      getOrganizationRole: () => "owner",
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "free",
        billingInterval: null,
        active: false,
        status: "free",
        cancelAtPeriodEnd: false,
        periodEnd: null,
      }),
      openUpgradePage,
      listDeletedFiles,
    });

    const deletedFilesButton = findButton(t("storage.deletedFiles"));
    const upgradeButton = findButton(t("subscription.upgrade"));
    expect(deletedFilesButton).toBeDefined();
    expect(upgradeButton).toBeDefined();

    await upgradeButton?.click();
    expect(openUpgradePage).toHaveBeenCalledTimes(1);

    await deletedFilesButton?.click();
    await nextTask();
    expect(listDeletedFiles).toHaveBeenCalledTimes(1);
  });

  it("shows Manage subscription instead of Upgrade for active official cloud owners near limit", async () => {
    const openBillingManagementPage = vi.fn(() => {});
    openConnectedSettingsTab({
      getStorageStatus: () => ({ storageUsedBytes: 95, storageLimitBytes: 100 }),
      getStorageDisplayState: () => "near_limit",
      getApiBaseUrl: () => "https://api.synch.run",
      getOrganizationRole: () => "owner",
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "plus",
        billingInterval: "monthly",
        active: true,
        status: "active",
        cancelAtPeriodEnd: false,
        periodEnd: null,
      }),
      openBillingManagementPage,
    });

    expect(findButton(t("storage.deletedFiles"))).toBeDefined();
    expect(findButton(t("subscription.upgrade"))).toBeUndefined();
    const manageButton = findButton(t("subscription.manage"));
    expect(manageButton).toBeDefined();

    await manageButton?.click();
    expect(openBillingManagementPage).toHaveBeenCalledTimes(1);
  });

  it("hides billing recovery controls on self-hosted servers while keeping Deleted files", () => {
    openConnectedSettingsTab({
      getStorageStatus: () => ({ storageUsedBytes: 100, storageLimitBytes: 100 }),
      getStorageDisplayState: () => "needs_more_storage",
      getApiBaseUrl: () => "https://sync.example.com",
      getOrganizationRole: () => "owner",
    });

    expect(findButton(t("storage.deletedFiles"))).toBeDefined();
    expect(findButton(t("subscription.upgrade"))).toBeUndefined();
    expect(findButton(t("subscription.manage"))).toBeUndefined();
  });

  it.each(["member", null] as const)(
    "hides billing recovery controls for non-billing organization role %s while keeping Deleted files",
    (role) => {
      openConnectedSettingsTab({
        getStorageStatus: () => ({ storageUsedBytes: 100, storageLimitBytes: 100 }),
        getStorageDisplayState: () => "needs_more_storage",
        getApiBaseUrl: () => "https://api.synch.run",
        getOrganizationRole: () => role,
      });

      expect(findButton(t("storage.deletedFiles"))).toBeDefined();
      expect(findButton(t("subscription.upgrade"))).toBeUndefined();
      expect(findButton(t("subscription.manage"))).toBeUndefined();
    },
  );

  it("shows server_paused sync state with a Retry connection button", async () => {
    const setSyncEnabled = vi.fn(async () => {});
    openConnectedSettingsTab({
      getSyncState: () => "server_paused",
      getSyncProgress: () => ({ completedEntries: 12, totalEntries: 12 }),
      isSyncEnabled: () => false,
      setSyncEnabled,
    });

    expect(getSettingDescriptions()[0]).toBe(t("sync.state.server_paused"));
    expect(getSettingClasses()[0]).toContain("synch-sync-server-paused");
    const retryButton = findButton(t("plugin.retryServer"));
    expect(retryButton).toBeDefined();

    await retryButton?.click();
    expect(setSyncEnabled).toHaveBeenCalledWith(true);
  });

  it("shows that more storage is needed when quota state has no live usage snapshot", () => {
    openConnectedSettingsTab({
      getStorageStatus: () => null,
      getStorageDisplayState: () => "needs_more_storage",
    });

    expect(getSettingDescriptions()[1]).toBe(t("storage.needsMore"));
    expect(getProgressBarComponents()[0]?.value).toBe(0);
    expect(getSettingClasses()[1]).toContain("synch-storage-needs-more");
    expect(getSettingClasses()[1]).not.toContain("synch-storage-warning");
  });

  it("shows unlimited remote storage usage without a zero-byte limit", () => {
    openStorageSettings({ storageUsedBytes: 24_300_000, storageLimitBytes: 0 });

    expect(getSettingNames().slice(0, 2)).toEqual([t("sync.label"), t("storage.label")]);
    expect(getSettingDescriptions()[0]).toBe(`${t("sync.state.up_to_date")} 100% - 12 / 12`);
    expect(getSettingDescriptions()[1]).toBe("24.3 MB");
    expect(getProgressBarComponents()[0]?.value).toBe(0);
    expect(getSettingClasses()[2]).not.toContain("synch-storage-warning");
  });

  it("reserves the storage row before the websocket reports usage", () => {
    openStorageSettings(null);

    expect(getSettingNames().slice(0, 2)).toEqual([t("sync.label"), t("storage.label")]);
    expect(getSettingDescriptions()[0]).toBe(`${t("sync.state.up_to_date")} 100% - 12 / 12`);
    expect(getSettingDescriptions()[1]).toBe(t("storage.checking"));
    expect(getProgressBarComponents().map(({ value }) => value)).toEqual([0]);
  });
});

function getSyncSpinnerElements() {
  return getCreatedElements().filter((element) => element.classes.includes("synch-sync-spinner"));
}

function getBlockedFileWarningElements() {
  return getCreatedElements().filter((element) =>
    element.classes.includes("synch-sync-blocked-file-warning-icon"),
  );
}

function getBlockedFileWarningGlyphElements() {
  return getCreatedElements().filter((element) =>
    element.classes.includes("synch-blocked-file-icon-glyph"),
  );
}

function getBlockedFileWarningStatusTextElements() {
  return getCreatedElements().filter(
    (element) => element.tag === "span" && element.classes.includes("synch-sr-only"),
  );
}
