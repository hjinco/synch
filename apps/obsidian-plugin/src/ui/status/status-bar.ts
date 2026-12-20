import type { UserVisibleSyncProgress } from "@synch/sync-runtime";
import { setIcon, type Plugin } from "obsidian";

import { t } from "../../i18n";
import { formatSyncStatusLabel } from "../../i18n/sync-status";
import type {
  AppWithSettings,
  SynchStorageDisplayState,
  SynchSyncState,
} from "../contracts";

export interface SynchStatusBarState {
  getSyncState(): SynchSyncState;
  getSyncPercent(): number;
  getSyncProgress?(): UserVisibleSyncProgress;
  getStorageDisplayState(): SynchStorageDisplayState;
  getConflictCount?(): number;
  openConflictPane?(): void | Promise<void>;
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

export function updateStatusAttributes(element: HTMLElement, source: SynchStatusBarState) {
  const state = source.getSyncState();
  const percent = source.getSyncPercent();
  const storage = source.getStorageDisplayState();
  const conflictCount = Math.max(0, source.getConflictCount?.() ?? 0);
  const hasStorageWarning = storage !== "normal";
  const label = storage === "needs_more_storage"
    ? t("storage.needsMore")
    : hasStorageWarning
      ? t("status.storageAlmostFull")
      : formatSyncStatusLabel(state, percent, source.getSyncProgress?.());

  element.toggleClass("synch-status-storage-warning", storage === "near_limit");
  element.toggleClass("synch-status-storage-needs-more", storage === "needs_more_storage");
  element.toggleClass("synch-status-has-conflicts", conflictCount > 0);
  element.setAttribute("aria-label", label);
  element.setAttribute("data-synch-sync-state", state);
  element.setAttribute("data-synch-sync-percent", String(percent));
  element.setAttribute("data-synch-storage-warning", String(hasStorageWarning));
  element.setAttribute("data-synch-storage-state", storage);
  element.setAttribute("data-synch-conflict-count", String(conflictCount));
  return { state, hasStorageWarning, conflictCount };
}

export class SynchStatusBar {
  private statusBar: HTMLElement | null = null;
  private icon: HTMLElement | null = null;
  private conflictBadge: HTMLElement | null = null;

  constructor(
    private readonly plugin: Plugin,
    private readonly state: SynchStatusBarState,
  ) {}

  initialize(): void {
    this.statusBar = this.plugin.addStatusBarItem();
    this.statusBar.addClass("synch-status-bar");
    this.statusBar.empty();
    this.statusBar.setAttribute("role", "button");
    this.icon = this.statusBar.createSpan({
      cls: "synch-status-bar-icon",
    });
    this.icon.setAttribute("aria-hidden", "true");
    this.plugin.registerDomEvent(this.statusBar, "click", () => {
      openSynchSettings(this.plugin);
    });
    this.refresh();
  }

  refresh(): void {
    if (!this.statusBar) {
      return;
    }

    const { state, hasStorageWarning, conflictCount } = updateStatusAttributes(
      this.statusBar,
      this.state,
    );
    for (const className of STATUS_BAR_STATE_CLASSES) {
      this.statusBar.removeClass(className);
    }
    this.statusBar.addClass(getStatusBarStateClass(state));
    this.statusBar.removeAttribute("title");
    if (this.icon) {
      setIcon(this.icon, hasStorageWarning ? "triangle-alert" : getStatusBarIcon(state));
    }

    if (conflictCount > 0) {
      const badgeLabel = t("conflict.badge", { count: conflictCount });
      if (!this.conflictBadge) {
        const badge = this.statusBar.createSpan({
          cls: "synch-status-bar-conflicts",
        });
        badge.setAttribute("role", "button");
        badge.setAttribute("tabindex", "0");
        const openConflicts = (event: Event) => {
          event.stopPropagation();
          void this.state.openConflictPane?.();
        };
        this.plugin.registerDomEvent(badge, "click", openConflicts);
        this.plugin.registerDomEvent(badge, "keydown", (event: KeyboardEvent) => {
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
