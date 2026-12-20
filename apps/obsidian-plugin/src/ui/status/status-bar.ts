import type { UserVisibleSyncProgress } from "@synch/sync-runtime";
import { setIcon, type Plugin } from "obsidian";

import { t } from "../../i18n";
import { formatSyncStatusLabel } from "../../i18n/sync-status";
import type {
  AppWithSettings,
  SynchStorageDisplayState,
  SynchSyncState,
} from "../contracts";
import { createNativeIconButton } from "../native-button";

export interface SynchStatusBarState {
  getSyncState(): SynchSyncState;
  getSyncPercent(): number;
  getSyncProgress?(): UserVisibleSyncProgress;
  getStorageDisplayState(): SynchStorageDisplayState;
}

const STATUS_BAR_STATE_CLASSES = [
  "synch-status-not-ready",
  "synch-status-paused",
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

export function updateStatusAttributes(
  element: HTMLElement,
  source: SynchStatusBarState,
  labelTarget: HTMLElement = element,
) {
  const state = source.getSyncState();
  const percent = source.getSyncPercent();
  const storage = source.getStorageDisplayState();
  const hasStorageWarning = storage !== "normal";
  const label = storage === "needs_more_storage"
    ? t("storage.needsMore")
    : hasStorageWarning
      ? t("status.storageAlmostFull")
      : formatSyncStatusLabel(state, percent, source.getSyncProgress?.());

  element.toggleClass("synch-status-storage-warning", storage === "near_limit");
  element.toggleClass("synch-status-storage-needs-more", storage === "needs_more_storage");
  labelTarget.setAttribute("aria-label", label);
  element.setAttribute("data-synch-sync-state", state);
  element.setAttribute("data-synch-sync-percent", String(percent));
  element.setAttribute("data-synch-storage-warning", String(hasStorageWarning));
  element.setAttribute("data-synch-storage-state", storage);
  return { state, hasStorageWarning };
}

export class SynchStatusBar {
  private statusBar: HTMLElement | null = null;
  private button: HTMLButtonElement | null = null;
  private icon: HTMLElement | null = null;

  constructor(
    private readonly plugin: Plugin,
    private readonly state: SynchStatusBarState,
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
    this.plugin.registerDomEvent(this.button, "click", () => {
      openSynchSettings(this.plugin);
    });
    this.refresh();
  }

  refresh(): void {
    if (!this.statusBar || !this.button) {
      return;
    }

    const { state, hasStorageWarning } = updateStatusAttributes(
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
      setIcon(this.icon, hasStorageWarning ? "triangle-alert" : getStatusBarIcon(state));
    }
  }
}
