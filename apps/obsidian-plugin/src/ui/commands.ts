import { Notice, type Plugin } from "obsidian";

import { t } from "../i18n";
import { confirmDisconnectVault, confirmSignOut } from "./modals/confirm-modal";

export interface SynchCommandController {
  showAuthStatus(): Promise<void>;
  showRemoteVaultStatus(): Promise<void>;
  beginDeviceLogin(): Promise<void>;
  signOutDevice(): Promise<void>;
  createRemoteVaultFromPrompt(): Promise<void>;
  connectRemoteVaultFromPrompt(): Promise<void>;
  disconnectRemoteVault(): Promise<void>;
  hasConnectedRemoteVault(): boolean;
  openExportDeviceSetup(): Promise<void>;
  openVersionHistoryPane(): Promise<void>;
  openConflictPane(): Promise<void>;
  openSyncLogs(): void;
  openDeletedFiles(): void;
  isSyncEnabled(): boolean;
  setSyncEnabled(enabled: boolean): Promise<void>;
  syncNow(): Promise<void>;
}

async function setSyncEnabledWithNotice(
  controller: Pick<SynchCommandController, "setSyncEnabled">,
  enabled: boolean,
): Promise<void> {
  try {
    await controller.setSyncEnabled(enabled);
  } catch {
    new Notice(t(enabled ? "error.autoSyncResume" : "sync.pauseSaveFailed"));
  }
}

export function registerSynchCommands(
  plugin: Plugin,
  controller: SynchCommandController,
): void {
  plugin.addCommand({
    id: "sync-now",
    name: t("sync.now"),
    callback: () => controller.syncNow(),
  });
  plugin.addCommand({
    id: "stop-sync",
    name: t("sync.stop"),
    checkCallback: (checking) => {
      if (!controller.isSyncEnabled()) {
        return false;
      }
      if (!checking) {
        void setSyncEnabledWithNotice(controller, false);
      }
      return true;
    },
  });
  plugin.addCommand({
    id: "start-sync",
    name: t("sync.start"),
    checkCallback: (checking) => {
      if (controller.isSyncEnabled()) {
        return false;
      }
      if (!checking) {
        void setSyncEnabledWithNotice(controller, true);
      }
      return true;
    },
  });
  plugin.addCommand({
    id: "open-sync-logs",
    name: t("diagnostics.openCommand"),
    callback: () => controller.openSyncLogs(),
  });
  plugin.addCommand({
    id: "open-deleted-files",
    name: t("deleted.header"),
    callback: () => controller.openDeletedFiles(),
  });
  plugin.addCommand({
    id: "show-auth-status",
    name: t("auth.showStatus"),
    callback: () => controller.showAuthStatus(),
  });
  plugin.addCommand({
    id: "show-vault-status",
    name: t("vault.showStatus"),
    callback: () => controller.showRemoteVaultStatus(),
  });
  plugin.addCommand({
    id: "open-version-history",
    name: t("version.header"),
    callback: () => controller.openVersionHistoryPane(),
  });

  plugin.addCommand({
    id: "open-conflicts",
    name: t("conflict.openPane"),
    callback: () => controller.openConflictPane(),
  });
}

/** Account mutations become available once the saved session has been checked. */
export function registerSynchAccountCommands(plugin: Plugin, controller: SynchCommandController): void {
  plugin.addCommand({
    id: "sign-in-on-this-device",
    name: t("auth.signInOnThisDevice"),
    callback: () => controller.beginDeviceLogin(),
  });
  plugin.addCommand({
    id: "sign-out-on-this-device",
    name: t("auth.signOut"),
    callback: async () => {
      if (!(await confirmSignOut(plugin.app))) {
        return;
      }
      await controller.signOutDevice();
    },
  });
  plugin.addCommand({
    id: "create-vault",
    name: t("vault.create"),
    callback: () => controller.createRemoteVaultFromPrompt(),
  });
  plugin.addCommand({
    id: "connect-vault",
    name: t("vault.connect"),
    callback: () => controller.connectRemoteVaultFromPrompt(),
  });
  plugin.addCommand({
    id: "disconnect-vault",
    name: t("vault.disconnect"),
    callback: async () => {
      if (!(await confirmDisconnectVault(plugin.app))) {
        return;
      }
      await controller.disconnectRemoteVault();
    },
  });
  plugin.addCommand({
    id: "export-device-setup",
    name: t("setupUri.export"),
    checkCallback: (checking) => {
      if (!controller.hasConnectedRemoteVault()) return false;
      if (!checking) void controller.openExportDeviceSetup();
      return true;
    },
  });
}
