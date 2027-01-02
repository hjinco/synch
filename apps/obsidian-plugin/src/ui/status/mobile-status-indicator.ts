import type { Command, Menu, Plugin } from "obsidian";
import { t } from "../../i18n";
import type { SynchStorageDisplayState } from "../contracts";
import { openSynchSettings, type SynchStatusBarController } from "./status-bar";
import { openSynchStatusMenu } from "./status-menu";
import { statusButtonPlacement } from "./navigation";
import { showActionNotice } from "./action-notice";

const storageMessages = {
  approaching_limit: "status.storageApproachingLimit",
  near_limit: "status.storageAlmostFull",
  needs_more_storage: "storage.needsMore",
} as const;

export class SynchMobileStatusIndicator {
  private command?: Command;
  private menu?: Menu;
  private loadingTimer?: number;
  private storage: SynchStorageDisplayState = "normal";

  constructor(
    private readonly plugin: Plugin,
    private readonly source: SynchStatusBarController,
  ) {}

  initialize(command: Command): void {
    this.command = command;
    this.plugin.register(() => {
      this.cancelLoadingTimer();
      this.command = undefined;
      const menu = this.menu;
      this.menu = undefined;
      menu?.hide();
    });
    this.refresh();
  }

  readonly showMenu = (): void => {
    if (this.menu) return;
    const menu = openSynchStatusMenu(this.plugin, this.source);
    this.menu = menu;
    menu.onHide(() => {
      if (this.menu !== menu) return;
      this.menu = undefined;
      this.refresh();
    });
  };

  refresh(): void {
    if (!this.command) return;
    const state = this.source.getSyncState();
    if (state === "syncing" || state === "reconciling") {
      // Avoid flashing the icon and redrawing navigation for very short transfers.
      if (this.command.icon !== "loader" && this.loadingTimer === undefined) {
        this.loadingTimer = window.setTimeout(() => {
          this.loadingTimer = undefined;
          this.setIcon("loader");
        }, 250);
      }
    } else {
      this.cancelLoadingTimer();
      this.setIcon("cloud");
    }
    if (this.menu) return;
    const storage = this.source.getStorageDisplayState();
    if (storage === this.storage) return;
    this.storage = storage;
    // A rejected upload has its own pause notice. A full snapshot can arrive without one.
    if (storage === "normal" || this.source.hasStorageQuotaIssue()) return;
    showActionNotice(t(storageMessages[storage]), t("status.openSettings"), () => openSynchSettings(this.plugin));
  }

  private cancelLoadingTimer(): void {
    if (this.loadingTimer !== undefined) window.clearTimeout(this.loadingTimer);
    this.loadingTimer = undefined;
  }

  private setIcon(icon: "cloud" | "loader"): void {
    if (!this.command || this.command.icon === icon) return;
    this.command.icon = icon;
    // Android caches the command icon until the native navigation bar redraws.
    if (statusButtonPlacement(this.plugin.app) === "pinned") {
      window.dispatchEvent(new Event("resize"));
    }
  }
}
