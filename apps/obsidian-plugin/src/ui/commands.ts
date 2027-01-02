import { Notice, type Command, type Plugin } from "obsidian";

import { t, type SynchMessageKey } from "../i18n";
import type { SynchMobileStatusIndicator } from "./status/mobile-status-indicator";
import { confirmDisconnectVault, confirmSignOut } from "./modals/confirm-modal";

export interface SynchCommandController {
  showAuthStatus(): Promise<void>;
  showRemoteVaultStatus(): Promise<void>;
  isChangingApiServer(): boolean;
  beginDeviceLogin(): Promise<void>;
  signOutDevice(): Promise<void>;
  createRemoteVaultFromPrompt(): Promise<void>;
  connectRemoteVaultFromPrompt(): Promise<void>;
  disconnectRemoteVault(): Promise<void>;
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

function localizedCommands(plugin: Plugin) {
  const labels: Array<{ command: Command; prefix: string; key: SynchMessageKey }> = [];
  return {
    add: (key: SynchMessageKey, options: Omit<Command, "name">) => {
      const name = t(key);
      const command = plugin.addCommand({ ...options, name });
      // Obsidian prefixes the registered name with the plugin name.
      const prefix = command.name.slice(0, -name.length);
      labels.push({ command, prefix, key });
      return command;
    },
    refresh: () => {
      for (const { command, prefix, key } of labels) command.name = prefix + t(key);
    },
  };
}

export function registerSynchCommands(
  plugin: Plugin,
  controller: SynchCommandController,
  mobileStatus?: Pick<SynchMobileStatusIndicator, "initialize" | "showMenu">,
): () => void {
  const { add, refresh } = localizedCommands(plugin);
  if (mobileStatus) {
    const command = add("status.show", { id: "show-sync-status", icon: "cloud", callback: mobileStatus.showMenu });
    mobileStatus.initialize(command);
  }
  add("sync.now", {
    id: "sync-now",
    callback: () => controller.syncNow(),
  });
  add("sync.stop", {
    id: "stop-sync",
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
  add("sync.start", {
    id: "start-sync",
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
  add("diagnostics.openCommand", {
    id: "open-sync-logs",
    callback: () => controller.openSyncLogs(),
  });
  add("deleted.header", {
    id: "open-deleted-files",
    callback: () => controller.openDeletedFiles(),
  });
  add("auth.showStatus", {
    id: "show-auth-status",
    callback: () => controller.showAuthStatus(),
  });
  add("vault.showStatus", {
    id: "show-vault-status",
    callback: () => controller.showRemoteVaultStatus(),
  });
  add("version.header", {
    id: "open-version-history",
    callback: () => controller.openVersionHistoryPane(),
  });

  add("conflict.openPane", {
    id: "open-conflicts",
    callback: () => controller.openConflictPane(),
  });
  return refresh;
}

/** Account mutations become available once the saved session has been checked. */
export function registerSynchAccountCommands(plugin: Plugin, controller: SynchCommandController): () => void {
  const { add, refresh } = localizedCommands(plugin);
  add("auth.signInOnThisDevice", {
    id: "sign-in-on-this-device",
    checkCallback: (checking) => {
      if (controller.isChangingApiServer()) return false;
      if (!checking) void controller.beginDeviceLogin();
      return true;
    },
  });
  add("auth.signOut", {
    id: "sign-out-on-this-device",
    callback: async () => {
      if (!(await confirmSignOut(plugin.app))) {
        return;
      }
      await controller.signOutDevice();
    },
  });
  add("vault.create", {
    id: "create-vault",
    callback: () => controller.createRemoteVaultFromPrompt(),
  });
  add("vault.connect", {
    id: "connect-vault",
    callback: () => controller.connectRemoteVaultFromPrompt(),
  });
  add("vault.disconnect", {
    id: "disconnect-vault",
    callback: async () => {
      if (!(await confirmDisconnectVault(plugin.app))) {
        return;
      }
      await controller.disconnectRemoteVault();
    },
  });
  return refresh;
}
