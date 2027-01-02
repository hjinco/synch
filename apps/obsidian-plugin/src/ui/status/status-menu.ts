import { Menu, Notice, type Plugin } from "obsidian";

import { t } from "../../i18n";
import {
  getStatusSummary,
  openSynchSettings,
  type SynchStatusBarController,
} from "./status-bar";

async function setSyncEnabledWithNotice(
  controller: Pick<SynchStatusBarController, "setSyncEnabled">,
  enabled: boolean,
): Promise<void> {
  try {
    await controller.setSyncEnabled(enabled);
  } catch {
    new Notice(t(enabled ? "error.autoSyncResume" : "sync.pauseSaveFailed"));
  }
}

export function openSynchStatusMenu(
  plugin: Plugin,
  controller: SynchStatusBarController,
  anchorEl?: HTMLElement,
): Menu {
  const { label, icon, recording, conflictCount } = getStatusSummary(controller);
  const enabled = controller.isSyncEnabled();
  const canSyncNow = enabled && controller.hasConnectedRemoteVault();
  const menu = new Menu();

  menu.addItem((item) => {
    item
      .setTitle(label)
      .setIcon(icon)
      .setDisabled(true);
  });

  menu.addSeparator();

  menu.addItem((item) => {
    item
      .setTitle(enabled ? t("sync.stop") : t("sync.start"))
      .setIcon(enabled ? "pause" : "play")
      .onClick(() => {
        void setSyncEnabledWithNotice(controller, !enabled);
      });
  });

  menu.addItem((item) => {
    item
      .setTitle(t("sync.now"))
      .setIcon("refresh-cw")
      .setDisabled(!canSyncNow)
      .onClick(() => {
        void controller.syncNow();
      });
  });

  menu.addSeparator();

  menu.addItem((item) => {
    item
      .setTitle(t("diagnostics.open"))
      .setIcon("file-text")
      .onClick(() => {
        controller.openSyncLogs();
      });
  });

  if (recording) {
    menu.addItem(item => item
      .setTitle(t("diagnostics.stopRecording"))
      .setIcon("square")
      .onClick(() => controller.setRecordingSyncLogs(false)));
  }

  menu.addItem((item) => {
    item
      .setTitle(t("deleted.header"))
      .setIcon("trash-2")
      .onClick(() => {
        controller.openDeletedFiles();
      });
  });

  menu.addItem((item) => {
    item
      .setTitle(!anchorEl && conflictCount > 0
        ? `${t("status.openConflicts")} · ${t("conflict.badge", { count: conflictCount })}`
        : t("status.openConflicts"))
      .setIcon("git-compare")
      .onClick(() => {
        void controller.openConflictPane();
      });
  });

  menu.addSeparator();

  menu.addItem((item) => {
    item
      .setTitle(t("status.openSettings"))
      .setIcon("settings")
      .onClick(() => {
        openSynchSettings(plugin);
      });
  });

  const doc = anchorEl?.ownerDocument ?? activeDocument;
  const rect = anchorEl?.getBoundingClientRect();
  // Mobile commands have no DOM anchor. Leave room for the menu above navigation.
  menu.showAtPosition({
    x: rect?.right ?? doc.documentElement.clientWidth / 3,
    y: rect?.top ?? doc.documentElement.clientHeight / 3,
  }, doc);
  return menu;
}
