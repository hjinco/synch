import { App, ButtonComponent, Notice, setIcon, Setting } from "obsidian";
import { getServerDeployment } from "../../../config";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import type { SynchBlockedSyncFile, SynchStorageDisplayState, SynchSyncState } from "../../contracts";
import { createBlockedFileWarningButton } from "../../blocked-files/blocked-file-warning";
import { LiveRegionAnnouncer } from "../../live-region";
import { formatStorageDescription, formatSyncDescription, getStoragePercent, shouldShowSyncSpinner } from "../format";
import { openDeletedFilesModal } from "./remote-vault";
import {
  BlockedFileWarningControls,
  ProgressBarControl,
  RefreshSettings,
  StorageRowSettingControls,
  SyncRowSettingControls,
} from "./shared";

export function populateSyncPausedSetting(setting: Setting, message: string): void {
  setting.setName(t("sync.paused")).setDesc(message);
}

export function populateInitialSyncBannerSetting(setting: Setting): void {
  setting.settingEl.addClass("synch-initial-sync-banner");
  setting.setName("").setDesc("");
  setting.descEl.empty();
  const content = setting.descEl.createDiv({ cls: "synch-initial-sync-banner-content" });
  const icon = content.createSpan({ cls: "synch-initial-sync-banner-icon" });
  setIcon(icon, "triangle-alert");
  icon.setAttribute("aria-hidden", "true");
  content.createSpan({
    cls: "synch-initial-sync-banner-text",
    text: t("sync.initialSyncBanner"),
  });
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
  const getSyncDescription = (): string => {
    if (controller.isPendingInitialSync() && !controller.isSyncEnabled()) {
      const vaultName = controller.getRemoteVaultName();
      return vaultName
        ? t("sync.pausedBeforeInitialSyncNamed", { name: vaultName })
        : t("sync.pausedBeforeInitialSync");
    }
    return formatSyncDescription(
      controller.getSyncState(),
      controller.getSyncPercent(),
      controller.getSyncProgress(),
    );
  };
  const initialSyncState = controller.getSyncState();
  const initialSyncDescription = getSyncDescription();
  syncSetting.setName(t("sync.label")).setDesc(initialSyncDescription);
  syncSetting.descEl.empty();
  const syncDescriptionEl = syncSetting.descEl.createSpan({
    text: initialSyncDescription,
  });
  const announcer = new LiveRegionAnnouncer(syncSetting.settingEl);
  let lastAnnouncedState = initialSyncState;
  const refreshSyncDescription = (): void => {
    syncDescriptionEl.setText(getSyncDescription());
    const nextState = controller.getSyncState();
    if (nextState !== lastAnnouncedState) {
      lastAnnouncedState = nextState;
      announcer.polite(formatSyncStateAnnouncement(nextState));
    }
  };
  const blockedFileWarning = createBlockedFileWarningControls(syncSetting, controller);
  blockedFileWarning.refreshBlockedFileWarning();
  let spinnerEl: HTMLElement | null = null;
  const refreshSyncSpinner = (): void => {
    const shouldShow = shouldShowSyncSpinner(controller.getSyncState());
    if (shouldShow && !spinnerEl) {
      spinnerEl = syncSetting.nameEl.createSpan({
        cls: "synch-sync-spinner",
      });
      spinnerEl.setAttribute("aria-hidden", "true");
      setIcon(spinnerEl, "loader-circle");
      return;
    }

    if (!shouldShow && spinnerEl) {
      spinnerEl.remove();
      spinnerEl = null;
    }
  };
  const refreshSyncDisplayState = (): void => {
    syncSetting.settingEl.toggleClass(
      "synch-sync-server-paused",
      controller.getSyncState() === "server_paused",
    );
  };
  refreshSyncDisplayState();
  refreshSyncSpinner();
  const setSyncEnabled = async (enabled: boolean): Promise<void> => {
    try {
      await controller.setSyncEnabled(enabled);
    } catch {
      new Notice(t(enabled ? "error.autoSyncResume" : "sync.pauseSaveFailed"));
    }
  };
  if (controller.getSyncState() === "server_paused") {
    syncSetting.addButton((button) =>
      button.setButtonText(t("plugin.retryServer")).onClick(async () => {
        if (controller.isSyncEnabled()) {
          await controller.syncNow();
        } else {
          await setSyncEnabled(true);
        }
      }),
    );
  }
  if (controller.hasUnsavedPause()) {
    syncSetting.addButton((button) =>
      button.setButtonText(t("sync.retryPauseSave")).onClick(() => setSyncEnabled(false)),
    );
  }
  const enabled = controller.isSyncEnabled();
  const pendingInitialSync = controller.isPendingInitialSync();
  syncSetting.addButton((button) => {
    button
      .setButtonText(enabled ? t("sync.stop") : t("sync.start"))
      .onClick(() => setSyncEnabled(!enabled));
    if (!enabled && pendingInitialSync) {
      button.setCta();
    }
  });
  syncSetting.addButton((button) =>
    button
      .setButtonText(t("sync.now"))
      .setDisabled(!enabled || !controller.hasConnectedRemoteVault())
      .onClick(async () => {
        await controller.syncNow();
      }),
  );

  return {
    refreshSyncStatus(): void {
      refreshSyncDescription();
      refreshSyncDisplayState();
      refreshSyncSpinner();
    },
    refreshBlockedFileWarning: () => {
      blockedFileWarning.refreshBlockedFileWarning();
    },
    dispose(): void {
      announcer.destroy();
    },
  };
}

export function populateStorageStatusSetting(
  storageSetting: Setting,
  controller: SynchSettingsController,
  app?: App,
  refresh: RefreshSettings = () => {},
): StorageRowSettingControls {
  const storageStatus = controller.getStorageStatus();
  const storageDisplayState = controller.getStorageDisplayState();
  let storageProgressBar: ProgressBarControl | null = null;
  let recoveryButtons: ButtonComponent[] = [];
  let renderedButtonsKey = "";

  const syncRecoveryButtons = (displayState: SynchStorageDisplayState): void => {
    const isWarningOrOver =
      displayState === "near_limit" || displayState === "needs_more_storage";
    const apiBaseUrl =
      typeof controller.getApiBaseUrl === "function" ? controller.getApiBaseUrl() : null;
    const organizationRole =
      typeof controller.getOrganizationRole === "function"
        ? controller.getOrganizationRole()
        : null;
    const canManageBilling =
      isWarningOrOver &&
      apiBaseUrl !== null &&
      getServerDeployment(apiBaseUrl) === "official_cloud" &&
      organizationRole === "owner";
    const subscription =
      canManageBilling && typeof controller.getSubscriptionStatus === "function"
        ? controller.getSubscriptionStatus()
        : null;
    const billingAction = !canManageBilling
      ? "none"
      : subscription?.state === "loaded" && subscription.active
        ? "manage"
        : "upgrade";
    const nextKey = isWarningOrOver ? `${displayState}:${billingAction}` : "normal";
    if (nextKey === renderedButtonsKey) {
      return;
    }

    for (const button of recoveryButtons) {
      button.buttonEl.remove();
    }
    recoveryButtons = [];
    renderedButtonsKey = nextKey;

    if (!isWarningOrOver) {
      return;
    }

    if (app) {
      storageSetting.addButton((button) => {
        button.setButtonText(t("vault.viewDeletedFiles")).onClick(() => {
          openDeletedFilesModal(app, controller, refresh);
        });
        recoveryButtons.push(button);
      });
    }

    if (!canManageBilling) {
      return;
    }

    if (subscription?.state === "idle") {
      void controller.ensureSubscriptionStatusCheck();
    }

    if (billingAction === "manage") {
      storageSetting.addButton((button) => {
        button.setButtonText(t("subscription.manage")).onClick(() => {
          controller.openBillingManagementPage();
        });
        recoveryButtons.push(button);
      });
      return;
    }

    storageSetting.addButton((button) => {
      button
        .setButtonText(t("subscription.upgrade"))
        .setCta()
        .onClick(() => {
          controller.openUpgradePage();
        });
      recoveryButtons.push(button);
    });
  };

  storageSetting
    .setName(t("storage.label"))
    .setDesc(formatStorageDescription(storageStatus, storageDisplayState))
    .addProgressBar((progressBar) => {
      storageProgressBar = progressBar;
      progressBar.setValue(storageStatus ? getStoragePercent(storageStatus) : 0);
    });
  applyStorageDisplayState(storageSetting, storageDisplayState);
  syncRecoveryButtons(storageDisplayState);
  const announcer = new LiveRegionAnnouncer(storageSetting.settingEl);
  let lastAnnouncedDisplayState = storageDisplayState;

  return {
    refreshStorageStatus(): void {
      const nextStorageStatus = controller.getStorageStatus();
      const nextStorageDisplayState = controller.getStorageDisplayState();
      const nextDescription = formatStorageDescription(
        nextStorageStatus,
        nextStorageDisplayState,
      );
      storageSetting.setDesc(nextDescription);
      storageProgressBar?.setValue(
        nextStorageStatus ? getStoragePercent(nextStorageStatus) : 0,
      );
      applyStorageDisplayState(storageSetting, nextStorageDisplayState);
      syncRecoveryButtons(nextStorageDisplayState);
      if (nextStorageDisplayState !== lastAnnouncedDisplayState) {
        lastAnnouncedDisplayState = nextStorageDisplayState;
        announcer.polite(`${t("storage.label")}: ${nextDescription}`);
      }
    },
    dispose(): void {
      announcer.destroy();
    },
  };
}

function formatSyncStateAnnouncement(state: SynchSyncState): string {
  const label = state === "update_required"
    ? t("plugin.updateRequiredStatus")
    : t(`sync.state.${state}`);
  return `${t("sync.label")}: ${label}`;
}

function applyStorageDisplayState(
  storageSetting: Setting,
  storageDisplayState: SynchStorageDisplayState,
): void {
  storageSetting.settingEl.toggleClass(
    "synch-storage-warning",
    storageDisplayState === "near_limit",
  );
  storageSetting.settingEl.toggleClass(
    "synch-storage-needs-more",
    storageDisplayState === "needs_more_storage",
  );
}


function createBlockedFileWarningControls(
  syncSetting: Setting,
  controller: SynchSettingsController,
): BlockedFileWarningControls {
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

  return {
    refreshBlockedFileWarning(): void {
      run += 1;
      void refresh(run);
    },
  };
}
