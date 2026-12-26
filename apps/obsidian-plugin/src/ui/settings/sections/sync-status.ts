import { type ButtonComponent, Notice, type ProgressBarComponent, setIcon, Setting } from "obsidian";
import { getServerDeployment } from "../../../config";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import type {
  SynchBlockedSyncFile,
  SynchStorageDisplayState,
  SynchSyncState,
} from "../../contracts";
import { createBlockedFileWarningButton } from "../../blocked-files/blocked-file-warning";
import { LiveRegionAnnouncer } from "../../live-region";
import {
  formatStorageDescription,
  formatSyncDescription,
  getStoragePercent,
  isBillingManagerRole,
  shouldShowSyncSpinner,
} from "../format";
import type {
  RefreshSettings,
  StorageRowSettingControls,
  SyncRowSettingControls,
} from "./shared";

export function populateSyncPausedSetting(setting: Setting, message: string): void {
  setting.setName(t("sync.paused")).setDesc(message);
}

export function populateVaultConnectSetting(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): void {
  setting
    .setName(t("sync.label"))
    .setDesc(t("sync.connectRemoteVault"))
    .addButton((button) =>
      button.setButtonText(t("vault.create")).onClick(async () => {
        await controller.createRemoteVaultFromPrompt();
        refresh();
      }),
    )
    .addButton((button) =>
      button.setButtonText(t("vault.connect")).onClick(async () => {
        await controller.connectRemoteVaultFromPrompt();
        refresh();
      }),
    );
}

export function populateSyncStatusSetting(
  syncSetting: Setting,
  controller: SynchSettingsController,
): SyncRowSettingControls {
  syncSetting.setName(t("sync.label"));
  let description: HTMLElement;
  const announcer = new LiveRegionAnnouncer(syncSetting.settingEl);
  const refreshBlockedFileWarning = createBlockedFileWarningRefresh(syncSetting, controller);
  let toggle: ButtonComponent;
  let syncNow: ButtonComponent;
  let lastState: SynchSyncState | undefined;
  let spinner: HTMLElement | null = null;

  function refreshSyncStatus(): void {
    const state = controller.getSyncState();
    const text = formatSyncDescription(state, controller.getSyncPercent(), controller.getSyncProgress());
    if (lastState === undefined) {
      syncSetting.setDesc(text);
      // Keep the blocked file warning intact when the sync description changes.
      syncSetting.descEl.empty();
      description = syncSetting.descEl.createSpan({ text });
    } else {
      description.setText(text);
    }
    if (state === lastState) return;
    if (lastState !== undefined) announcer.polite(formatSyncStateAnnouncement(state));
    lastState = state;
    const serverPaused = state === "server_paused";
    const enabled = controller.isSyncEnabled();
    syncSetting.settingEl.toggleClass("synch-sync-server-paused", serverPaused);
    toggle.setButtonText(serverPaused ? t("plugin.retryServer") : t(enabled ? "sync.stop" : "sync.start"));
    syncNow.buttonEl.hidden = serverPaused;
    syncNow.setDisabled(serverPaused || !enabled || !controller.hasConnectedRemoteVault());

    if (shouldShowSyncSpinner(state)) {
      if (spinner) return;
      spinner = syncSetting.nameEl.createSpan({ cls: "synch-sync-spinner" });
      spinner.setAttribute("aria-hidden", "true");
      setIcon(spinner, "loader-circle");
    } else {
      spinner?.remove();
      spinner = null;
    }
  }

  const setSyncEnabled = async (enabled: boolean): Promise<void> => {
    try {
      await controller.setSyncEnabled(enabled);
    } catch {
      new Notice(t(enabled ? "error.autoSyncResume" : "sync.pauseSaveFailed"));
    }
  };
  if (controller.hasUnsavedPause()) {
    syncSetting.addButton((button) =>
      button.setButtonText(t("sync.retryPauseSave")).onClick(() => setSyncEnabled(false)),
    );
  }
  syncSetting.addButton((button) => {
    toggle = button.onClick(() => {
      const enabled = controller.isSyncEnabled();
      if (enabled && controller.getSyncState() === "server_paused") return controller.syncNow();
      return setSyncEnabled(!enabled);
    });
  });
  syncSetting.addButton((button) => {
    syncNow = button.setButtonText(t("sync.now")).onClick(() => controller.syncNow());
  });

  refreshSyncStatus();
  refreshBlockedFileWarning();
  return {
    refreshSyncStatus,
    refreshBlockedFileWarning,
    dispose(): void {
      announcer.destroy();
    },
  };
}

export function populateStorageStatusSetting(
  storageSetting: Setting,
  controller: SynchSettingsController,
): StorageRowSettingControls {
  const announcer = new LiveRegionAnnouncer(storageSetting.settingEl);
  let progress: ProgressBarComponent;
  let lastState: SynchStorageDisplayState | undefined;

  function refreshStorageStatus(): void {
    const status = controller.getStorageStatus();
    const state = controller.getStorageDisplayState();
    let description = formatStorageDescription(status, state);
    if (
      state !== "normal" &&
      getServerDeployment(controller.getApiBaseUrl()) === "official_cloud" &&
      !isBillingManagerRole(controller.getOrganizationRole())
    ) {
      description += ` ${t("storage.askAdminToUpgrade")}`;
    }
    storageSetting.setDesc(description);
    progress.setValue(status ? getStoragePercent(status) : 0);
    if (state === lastState) return;
    applyStorageDisplayState(storageSetting, state);
    if (lastState !== undefined) announcer.polite(`${t("storage.label")}: ${description}`);
    lastState = state;
  }

  storageSetting.setName(t("storage.label")).addProgressBar((bar) => {
    progress = bar;
  });
  refreshStorageStatus();
  return { refreshStorageStatus, dispose: () => announcer.destroy() };
}

function formatSyncStateAnnouncement(state: SynchSyncState): string {
  const label = state === "update_required"
    ? t("plugin.updateRequiredStatus")
    : t(`sync.state.${state}`);
  return `${t("sync.label")}: ${label}`;
}

function applyStorageDisplayState(setting: Setting, state: SynchStorageDisplayState): void {
  setting.settingEl.toggleClass("synch-storage-approaching", state === "approaching_limit");
  setting.settingEl.toggleClass("synch-storage-warning", state === "near_limit");
  setting.settingEl.toggleClass("synch-storage-needs-more", state === "needs_more_storage");
}

function createBlockedFileWarningRefresh(
  syncSetting: Setting,
  controller: SynchSettingsController,
): () => void {
  let run = 0;
  let warningButton: HTMLButtonElement | null = null;
  let warningStatusText: HTMLElement | null = null;

  async function refresh(currentRun: number): Promise<void> {
    let blockedFiles: SynchBlockedSyncFile[];
    try {
      blockedFiles = await controller.listBlockedSyncFiles();
    } catch {
      return;
    }
    if (currentRun !== run) {
      return;
    }

    warningButton?.remove();
    warningButton = null;
    warningStatusText?.remove();
    warningStatusText = null;
    if (blockedFiles.length === 0) {
      return;
    }

    const message = t("sync.incompatiblePathBlockedCount", { count: blockedFiles.length });
    warningButton = createBlockedFileWarningButton(syncSetting.descEl, {
      cls: "synch-sync-blocked-file-warning-icon",
      message,
      tooltipOptions: {
        delay: 1,
        placement: "right",
      },
    });
    warningStatusText = syncSetting.descEl.createSpan({
      cls: "synch-sr-only",
      text: ` ${message}`,
    });
  }

  return () => {
    run += 1;
    void refresh(run);
  };
}
