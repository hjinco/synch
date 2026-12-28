import { setIcon, type Plugin } from "obsidian";

import { t } from "../../i18n";
import {
  setSyncStateClass,
  updateStatusAttributes,
  type SynchStatusBarController,
} from "./status-bar";
import { openSynchStatusMenu } from "./status-menu";

export class SynchMobileStatusIndicator {
  private indicator: HTMLElement | null = null;
  private icon: HTMLElement | null = null;
  private conflictsOnly = false;
  private conflictBadge: HTMLElement | null = null;

  constructor(
    private readonly plugin: Plugin,
    private readonly state: SynchStatusBarController,
    private readonly rootEl: HTMLElement | null = null,
  ) {}

  initialize(): void {
    const rootEl = this.rootEl ?? activeDocument.body;
    this.indicator = rootEl.createEl("button", {
      cls: "synch-mobile-status-indicator",
    });
    this.indicator.setAttribute("type", "button");
    this.indicator.setAttribute("role", "button");
    this.indicator.setAttribute("aria-haspopup", "menu");
    this.icon = this.indicator.createSpan({
      cls: "synch-mobile-status-indicator-icon",
    });
    this.icon.setAttribute("aria-hidden", "true");
    this.plugin.registerDomEvent(this.indicator, "click", () => {
      if (!this.indicator) {
        return;
      }
      if (this.conflictsOnly) {
        void this.state.openConflictPane();
        return;
      }
      openSynchStatusMenu(this.plugin, this.state, this.indicator);
    });
    this.plugin.register(() => {
      this.indicator?.remove();
      this.indicator = null;
      this.icon = null;
      this.conflictBadge = null;
    });
    this.refresh();
  }

  refresh(): void {
    if (!this.indicator) {
      return;
    }

    const { state, hasStorageWarning, icon, conflictCount, recording } = updateStatusAttributes(
      this.indicator,
      this.state,
    );
    const hasConflicts = conflictCount > 0;
    const isIdleState = !recording && (state === "up_to_date" || state === "not_ready");
    const shouldHide = !hasStorageWarning && !hasConflicts && isIdleState;
    this.indicator.toggleClass("synch-mobile-status-indicator-hidden", shouldHide);
    setSyncStateClass(this.indicator, hasStorageWarning ? null : state);
    this.conflictsOnly = !hasStorageWarning && isIdleState && hasConflicts;
    if (this.icon) {
      setIcon(this.icon, this.conflictsOnly ? "git-merge" : icon);
    }

    if (this.conflictsOnly) {
      this.indicator.setAttribute("aria-label", t("conflict.badge", { count: conflictCount }));
    }

    if (hasConflicts) {
      if (!this.conflictBadge) {
        this.conflictBadge = this.indicator.createSpan({
          cls: "synch-mobile-status-indicator-badge",
        });
      }
      this.conflictBadge.setText(String(conflictCount));
    } else if (this.conflictBadge) {
      this.conflictBadge.remove();
      this.conflictBadge = null;
    }
  }
}
