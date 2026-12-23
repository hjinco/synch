import type { UserVisibleSyncProgress } from "@synch/sync-runtime";
import { setIcon, type Plugin } from "obsidian";

import { t } from "../../i18n";
import { formatSyncStatusLabel } from "../../i18n/sync-status";
import type { AppWithSettings, SynchStorageDisplayState, SynchSyncState } from "../contracts";
import { createNativeButton, createNativeIconButton } from "../native-button";

import { openSynchStatusMenu } from "./status-menu";

export interface SynchStatusBarState {
  getSyncState(): SynchSyncState;
  getSyncPercent(): number;
  getSyncProgress?(): UserVisibleSyncProgress;
  getStorageDisplayState(): SynchStorageDisplayState;
  getConflictCount?(): number;
}

export interface SynchStatusBarActions {
  isSyncEnabled(): boolean;
  hasConnectedRemoteVault(): boolean;
  setSyncEnabled(enabled: boolean): Promise<void>;
  syncNow(): Promise<void>;
  openSyncLogs(): void;
  openDeletedFiles(): void;
  openConflictPane(): void | Promise<void>;
}

export interface SynchStatusBarController extends SynchStatusBarState, SynchStatusBarActions {}

export const STATUS_BAR_STATE_CLASSES = [
  "synch-status-not-ready",
  "synch-status-paused",
  "synch-status-server-paused",
  "synch-status-pending",
  "synch-status-reconciling",
  "synch-status-syncing",
  "synch-status-offline",
  "synch-status-reconnecting",
  "synch-status-up-to-date",
  "synch-status-attention-needed",
  "synch-status-update-required",
];

export function getStatusBarStateClass(state: SynchSyncState): string {
  switch (state) {
    case "not_ready":
      return "synch-status-not-ready";
    case "paused":
      return "synch-status-paused";
    case "server_paused":
      return "synch-status-server-paused";
    case "pending":
      return "synch-status-pending";
    case "reconciling":
      return "synch-status-reconciling";
    case "syncing":
      return "synch-status-syncing";
    case "offline":
      return "synch-status-offline";
    case "reconnecting":
      return "synch-status-reconnecting";
    case "up_to_date":
      return "synch-status-up-to-date";
    case "attention_needed":
      return "synch-status-attention-needed";
    case "update_required":
      return "synch-status-update-required";
  }
}

export function getStatusBarIcon(state: SynchSyncState): string {
  switch (state) {
    case "not_ready":
      return "circle";
    case "paused":
      return "pause";
    case "server_paused":
      return "triangle-alert";
    case "pending":
      return "clock";
    case "reconciling":
      return "loader";
    case "syncing":
    case "reconnecting":
      return "loader";
    case "offline":
      return "wifi-off";
    case "up_to_date":
      return "check";
    case "attention_needed":
    case "update_required":
      return "triangle-alert";
  }
}

export function openSynchSettings(plugin: Plugin): void {
  const settings = (plugin.app as AppWithSettings).setting;
  settings?.open();
  settings?.openTabById(plugin.manifest.id);
}

export function getStatusSummary(source: SynchStatusBarState) {
  const state = source.getSyncState();
  const percent = source.getSyncPercent();
  const storage = source.getStorageDisplayState();
  const conflictCount = Math.max(0, source.getConflictCount?.() ?? 0);
  const hasStorageWarning = storage !== "normal";
  const hasConflicts = conflictCount > 0;
  const label =
    storage === "needs_more_storage"
      ? t("storage.needsMore")
      : storage === "near_limit"
        ? t("status.storageAlmostFull")
        : storage === "approaching_limit"
          ? t("status.storageApproachingLimit")
          : formatSyncStatusLabel(state, percent, source.getSyncProgress?.());
  const icon = hasStorageWarning ? "triangle-alert" : getStatusBarIcon(state);
  return { state, percent, storage, hasStorageWarning, conflictCount, hasConflicts, label, icon };
}

export function updateStatusAttributes(
  element: HTMLElement,
  source: SynchStatusBarState,
  labelTarget: HTMLElement = element,
) {
  const summary = getStatusSummary(source);

  element.toggleClass("synch-status-storage-approaching", summary.storage === "approaching_limit");
  element.toggleClass("synch-status-storage-warning", summary.storage === "near_limit");
  element.toggleClass("synch-status-storage-needs-more", summary.storage === "needs_more_storage");
  element.toggleClass("synch-status-has-conflicts", summary.hasConflicts);
  element.toggleClass("synch-status-conflicts", summary.hasConflicts);
  labelTarget.setAttribute("aria-label", summary.label);
  element.setAttribute("data-synch-sync-state", summary.state);
  element.setAttribute("data-synch-sync-percent", String(summary.percent));
  element.setAttribute("data-synch-storage-warning", String(summary.hasStorageWarning));
  element.setAttribute("data-synch-storage-state", summary.storage);
  element.setAttribute("data-synch-conflict-count", String(summary.conflictCount));
  return summary;
}

export class SynchStatusBar {
  private statusBar: HTMLElement | null = null;
  private button: HTMLButtonElement | null = null;
  private icon: HTMLElement | null = null;
  private conflictBadge: HTMLButtonElement | null = null;

  constructor(
    private readonly plugin: Plugin,
    private readonly state: SynchStatusBarController,
  ) {}

  initialize(): void {
    this.statusBar = this.plugin.addStatusBarItem();
    this.statusBar.addClass("synch-status-bar");
    this.statusBar.empty();
    const { button, iconEl } = createNativeIconButton(this.statusBar, {
      ariaLabel: "",
      cls: "synch-status-bar-button",
      iconCls: "synch-status-bar-icon",
    });
    this.button = button;
    this.icon = iconEl;
    button.setAttribute("aria-haspopup", "menu");
    const openMenu = () => openSynchStatusMenu(this.plugin, this.state, button);
    this.plugin.registerDomEvent(button, "click", openMenu);
    this.plugin.registerDomEvent(button, "keydown", (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar")
      ) {
        return;
      }
      event.preventDefault();
      openMenu();
    });
    this.refresh();
  }

  refresh(): void {
    if (!this.statusBar || !this.button) {
      return;
    }

    const { state, icon, conflictCount, hasConflicts } = updateStatusAttributes(
      this.statusBar,
      this.state,
      this.button,
    );
    for (const className of STATUS_BAR_STATE_CLASSES) {
      this.statusBar.removeClass(className);
    }
    this.statusBar.addClass(getStatusBarStateClass(state));
    this.statusBar.removeAttribute("title");
    this.button.removeAttribute("title");
    if (this.icon) {
      setIcon(this.icon, icon);
    }

    if (hasConflicts) {
      const badgeLabel = t("status.conflicts", { count: conflictCount });
      if (!this.conflictBadge) {
        const openConflicts = (event: Event) => {
          event.stopPropagation();
          void this.state.openConflictPane();
        };
        const badge = createNativeButton(this.statusBar, {
          ariaLabel: badgeLabel,
          cls: "synch-status-bar-conflicts",
          text: badgeLabel,
          onClick: openConflicts,
        });
        this.plugin.registerDomEvent(badge, "keydown", (event: KeyboardEvent) => {
          if (event.isComposing) {
            return;
          }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openConflicts(event);
          }
        });
        this.conflictBadge = badge;
      }
      this.conflictBadge.setText(badgeLabel);
      this.conflictBadge.setAttribute("aria-label", badgeLabel);
    } else if (this.conflictBadge) {
      this.conflictBadge.remove();
      this.conflictBadge = null;
    }
  }
}
