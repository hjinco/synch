import type { UserVisibleSyncProgress } from "@synch/sync-runtime";
import { setIcon, type Plugin } from "obsidian";

import { t } from "../../i18n";
import { formatSyncStatusLabel } from "../../i18n/sync-status";
import type {
  AppWithSettings,
  SynchStorageDisplayState,
  SynchSyncState,
} from "../contracts";
import { createNativeButton, createNativeIconButton } from "../native-button";

import { openSynchStatusMenu } from "./status-menu";

interface SynchStatusBarState {
  getSyncState(): SynchSyncState;
  getSyncPercent(): number;
  isRecordingSyncLogs(): boolean;
  getSyncProgress?(): UserVisibleSyncProgress;
  getStorageDisplayState(): SynchStorageDisplayState;
  getConflictCount(): number;
}

export interface SynchStatusBarController extends SynchStatusBarState {
  isSyncEnabled(): boolean;
  hasConnectedRemoteVault(): boolean;
  setSyncEnabled(enabled: boolean): Promise<void>;
  syncNow(): Promise<void>;
  openSyncLogs(): void;
  setRecordingSyncLogs(enabled: boolean): void;
  openDeletedFiles(): void;
  openConflictPane(): Promise<void>;
}

const STATUS_STYLES: Record<SynchSyncState, { className: string; icon: string }> = {
  not_ready: { className: "synch-status-not-ready", icon: "circle" },
  paused: { className: "synch-status-paused", icon: "pause" },
  server_paused: { className: "synch-status-server-paused", icon: "triangle-alert" },
  pending: { className: "synch-status-pending", icon: "clock" },
  reconciling: { className: "synch-status-reconciling", icon: "loader" },
  syncing: { className: "synch-status-syncing", icon: "loader" },
  offline: { className: "synch-status-offline", icon: "wifi-off" },
  reconnecting: { className: "synch-status-reconnecting", icon: "loader" },
  up_to_date: { className: "synch-status-up-to-date", icon: "check" },
  attention_needed: { className: "synch-status-attention-needed", icon: "triangle-alert" },
  update_required: { className: "synch-status-update-required", icon: "triangle-alert" },
};

const statusClasses = Object.values(STATUS_STYLES).map(({ className }) => className);

export function setSyncStateClass(element: HTMLElement, state: SynchSyncState | null): void {
  for (const className of statusClasses) element.removeClass(className);
  if (state) element.addClass(STATUS_STYLES[state].className);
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
  const conflictCount = source.getConflictCount();
  const hasStorageWarning = storage !== "normal";
  const recording = source.isRecordingSyncLogs();
  const status = storage === "needs_more_storage"
    ? t("storage.needsMore")
    : storage === "near_limit"
      ? t("status.storageAlmostFull")
      : storage === "approaching_limit"
        ? t("status.storageApproachingLimit")
        : formatSyncStatusLabel(state, percent, source.getSyncProgress?.());
  const icon = hasStorageWarning ? "triangle-alert" : STATUS_STYLES[state].icon;
  const label = recording ? `${status} · ${t("diagnostics.recording")}` : status;
  return { state, percent, storage, hasStorageWarning, conflictCount, label, icon, recording };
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
  element.toggleClass("synch-status-has-conflicts", summary.conflictCount > 0);
  labelTarget.toggleClass("synch-recording", summary.recording);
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
  private conflictBadge: HTMLElement | null = null;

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
    button.setAttribute("aria-haspopup", "menu");
    this.button = button;
    this.icon = iconEl;
    this.plugin.registerDomEvent(this.button, "click", () => {
      if (!this.statusBar) {
        return;
      }
      openSynchStatusMenu(this.plugin, this.state, this.button ?? this.statusBar);
    });
    this.refresh();
  }

  refresh(): void {
    if (!this.statusBar || !this.button) {
      return;
    }

    const { state, icon, conflictCount } = updateStatusAttributes(
      this.statusBar,
      this.state,
      this.button,
    );
    setSyncStateClass(this.statusBar, state);
    this.statusBar.removeAttribute("title");
    this.button.removeAttribute("title");
    if (this.icon) {
      setIcon(this.icon, icon);
    }

    if (conflictCount > 0) {
      const badgeLabel = t("conflict.badge", { count: conflictCount });
      if (!this.conflictBadge) {
        this.conflictBadge = createNativeButton(this.statusBar, {
          cls: "synch-status-bar-conflicts",
          ariaLabel: badgeLabel,
          onClick: (event) => {
            event.stopPropagation();
            void this.state.openConflictPane();
          },
        });
      }
      this.conflictBadge.setText(badgeLabel);
      this.conflictBadge.setAttribute("aria-label", badgeLabel);
    } else if (this.conflictBadge) {
      this.conflictBadge.remove();
      this.conflictBadge = null;
    }
  }
}
