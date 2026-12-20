import { setIcon, type Plugin } from "obsidian";

import {
  getStatusBarStateClass,
  openSynchSettings,
  updateStatusAttributes,
  type SynchStatusBarState,
} from "./status-bar";

export class SynchMobileStatusIndicator {
  private indicator: HTMLElement | null = null;
  private conflictBadge: HTMLElement | null = null;

  constructor(
    private readonly plugin: Plugin,
    private readonly state: SynchStatusBarState,
    private readonly rootEl: HTMLElement | null = null,
  ) {}

  initialize(): void {
    const rootEl = this.rootEl ?? activeDocument.body;
    this.indicator = rootEl.createEl("button", {
      cls: "synch-mobile-status-indicator",
    });
    this.indicator.setAttribute("type", "button");
    this.indicator.setAttribute("role", "button");
    const icon = this.indicator.createSpan({
      cls: "synch-mobile-status-indicator-icon",
    });
    icon.setAttribute("aria-hidden", "true");
    setIcon(icon, "triangle-alert");
    this.plugin.registerDomEvent(this.indicator, "click", () => {
      if ((this.state.getConflictCount?.() ?? 0) > 0 && this.state.openConflictPane) {
        void this.state.openConflictPane();
        return;
      }
      openSynchSettings(this.plugin);
    });
    this.plugin.register(() => {
      this.indicator?.remove();
      this.indicator = null;
      this.conflictBadge = null;
    });
    this.refresh();
  }

  refresh(): void {
    if (!this.indicator) {
      return;
    }

    const { state, hasStorageWarning, conflictCount, hasConflicts } = updateStatusAttributes(
      this.indicator,
      this.state,
    );
    const needsAttention = state === "attention_needed" || state === "update_required";
    this.indicator.toggleClass(
      "synch-mobile-status-indicator-hidden",
      !hasStorageWarning && !needsAttention && !hasConflicts,
    );
    for (const alert of ["attention_needed", "update_required"] as const) {
      this.indicator.toggleClass(
        getStatusBarStateClass(alert),
        !hasStorageWarning && state === alert,
      );
    }
    if (hasConflicts) {
      if (!this.conflictBadge) {
        this.conflictBadge = this.indicator.createSpan({
          cls: "synch-mobile-status-indicator-count",
        });
      }
      this.conflictBadge.textContent = String(conflictCount);
    } else if (this.conflictBadge) {
      this.conflictBadge.remove();
      this.conflictBadge = null;
    }
  }
}
