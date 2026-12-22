import type { SyncDiagnosticRecord } from "@synch/sync-runtime/diagnostics";
import { App, Modal, Notice, Setting, setIcon } from "obsidian";

import { t } from "../../i18n";
import { LiveRegionAnnouncer } from "../live-region";
import { copyReport } from "./diagnostic-report";
import {
  buildExportFilename,
  buildExportText,
  countBufferedRecords,
  downloadTextFile,
  filterSyncLogRecords,
  formatLogTimestamp,
  formatRecordDetailsSummary,
  type SyncLogFilter,
} from "./sync-logs-helpers";
import type { SynchSyncLogs } from "../contracts";

const AUTO_SCROLL_THRESHOLD_PX = 24;

const FILTER_OPTIONS: readonly { id: SyncLogFilter; label: () => string }[] = [
  { id: "all", label: () => t("diagnostics.filterAll") },
  { id: "errors", label: () => t("diagnostics.filterErrors") },
  { id: "warnings", label: () => t("diagnostics.filterWarnings") },
  { id: "files", label: () => t("diagnostics.filterFiles") },
];

export class SyncLogsModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private refreshTimer?: number;
  private announcer: LiveRegionAnnouncer | null = null;

  private displayedSnapshot: SynchSyncLogs = { count: 0, text: "", records: [] };
  private filter: SyncLogFilter = "all";
  private query = "";
  private paused = false;
  private autoPaused = false;
  private bufferedCount = 0;

  private searchInputEl: HTMLInputElement | null = null;
  private clearSearchButtonEl: HTMLButtonElement | null = null;
  private filterButtons = new Map<SyncLogFilter, HTMLButtonElement>();
  private pauseButtonEl: HTMLButtonElement | null = null;
  private pauseButtonIconEl: HTMLElement | null = null;
  private pauseButtonLabelEl: HTMLElement | null = null;
  private countEl: HTMLElement | null = null;
  private pausedBannerEl: HTMLElement | null = null;
  private pausedBannerTextEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private renderedEmptyState = false;

  constructor(
    app: App,
    private readonly options: {
      getSyncLogs: () => SynchSyncLogs;
      clearSyncLogs: () => void | Promise<void>;
      subscribeSyncLogs: (listener: () => void) => () => void;
    },
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("synch-logs-modal");
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.modalEl);
    this.displayedSnapshot = this.options.getSyncLogs();
    this.bufferedCount = 0;
    this.render();
    this.scrollToLatest();

    this.unsubscribe = this.options.subscribeSyncLogs(() => {
      this.refreshTimer ??= window.setTimeout(() => {
        this.refreshTimer = undefined;
        this.refresh();
      }, 50);
    });
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.resetElementRefs();
    this.announcer?.destroy();
    this.announcer = null;
    this.contentEl.empty();
  }

  private resetElementRefs(): void {
    this.searchInputEl = null;
    this.clearSearchButtonEl = null;
    this.filterButtons.clear();
    this.pauseButtonEl = null;
    this.pauseButtonIconEl = null;
    this.pauseButtonLabelEl = null;
    this.countEl = null;
    this.pausedBannerEl = null;
    this.pausedBannerTextEl = null;
    this.listEl = null;
  }

  private isFilterActive(): boolean {
    return this.filter !== "all" || this.query.trim().length > 0;
  }

  private getFilteredRecords(): SyncDiagnosticRecord[] {
    return filterSyncLogRecords(this.displayedSnapshot.records, this.filter, this.query);
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.resetElementRefs();

    new Setting(contentEl).setName(t("diagnostics.title")).setHeading();

    if (this.displayedSnapshot.count === 0) {
      this.renderedEmptyState = true;
      contentEl.createEl("p", {
        cls: "synch-diagnostics-empty",
        text: t("diagnostics.empty"),
      });
      this.announcer?.polite(t("diagnostics.empty"));
      this.renderActions(false);
      return;
    }

    this.renderedEmptyState = false;
    this.renderToolbar(contentEl);
    this.renderPausedBanner(contentEl);

    const listEl = contentEl.createDiv({ cls: "synch-logs-list" });
    listEl.setAttribute("role", "log");
    listEl.setAttribute("aria-live", "off");
    listEl.addEventListener("scroll", () => {
      this.handleListScroll();
    });
    this.listEl = listEl;

    this.renderLogRows();
    this.updatePausedControls();
    this.renderActions(true);
  }

  private renderToolbar(container: HTMLElement): void {
    const toolbarEl = container.createDiv({ cls: "synch-logs-toolbar" });

    // Search input
    const searchWrap = toolbarEl.createDiv({ cls: "synch-logs-search" });
    const searchIcon = searchWrap.createSpan({ cls: "synch-logs-search-icon" });
    searchIcon.setAttribute("aria-hidden", "true");
    setIcon(searchIcon, "search");

    const searchInput = searchWrap.createEl("input", {
      cls: "synch-logs-search-input",
      attr: {
        type: "text",
        placeholder: t("diagnostics.searchPlaceholder"),
        "aria-label": t("diagnostics.searchLabel"),
      },
    });
    searchInput.value = this.query;
    searchInput.addEventListener("input", () => {
      this.query = searchInput.value;
      this.updateClearSearchButton();
      this.renderLogRows();
    });
    this.searchInputEl = searchInput;

    const clearSearchButton = searchWrap.createEl("button", {
      cls: "synch-logs-search-clear",
      attr: {
        type: "button",
        "aria-label": t("diagnostics.clearSearch"),
      },
    });
    setIcon(clearSearchButton, "x");
    clearSearchButton.addEventListener("click", () => {
      this.query = "";
      if (this.searchInputEl) {
        this.searchInputEl.value = "";
        this.searchInputEl.focus();
      }
      this.updateClearSearchButton();
      this.renderLogRows();
    });
    this.clearSearchButtonEl = clearSearchButton;
    this.updateClearSearchButton();

    // Segmented filter buttons
    const filterGroup = toolbarEl.createDiv({
      cls: "synch-logs-filters",
      attr: { role: "group", "aria-label": t("diagnostics.searchLabel") },
    });
    for (const option of FILTER_OPTIONS) {
      const button = filterGroup.createEl("button", {
        cls: "synch-logs-filter-btn",
        text: option.label(),
        attr: { type: "button" },
      });
      if (option.id === this.filter) {
        button.addClass("is-active");
        button.setAttribute("aria-pressed", "true");
      } else {
        button.setAttribute("aria-pressed", "false");
      }
      button.addEventListener("click", () => {
        if (this.filter === option.id) {
          return;
        }
        this.filter = option.id;
        this.updateFilterButtons();
        this.renderLogRows();
      });
      this.filterButtons.set(option.id, button);
    }

    // Pause / Resume + Match count
    const rightGroup = toolbarEl.createDiv({ cls: "synch-logs-toolbar-right" });
    const pauseButton = rightGroup.createEl("button", {
      cls: "synch-logs-pause-btn",
      attr: { type: "button" },
    });
    const pauseIcon = pauseButton.createSpan({ cls: "synch-logs-pause-icon" });
    pauseIcon.setAttribute("aria-hidden", "true");
    const pauseLabel = pauseButton.createSpan({ cls: "synch-logs-pause-label" });
    pauseButton.addEventListener("click", () => {
      if (this.paused) {
        this.resumeLiveUpdates();
      } else {
        this.paused = true;
        this.autoPaused = false;
        this.updatePausedControls();
      }
    });
    this.pauseButtonEl = pauseButton;
    this.pauseButtonIconEl = pauseIcon;
    this.pauseButtonLabelEl = pauseLabel;

    this.countEl = rightGroup.createSpan({ cls: "synch-logs-count" });
  }

  private renderPausedBanner(container: HTMLElement): void {
    const bannerEl = container.createDiv({ cls: "synch-logs-paused-banner" });
    const messageWrap = bannerEl.createDiv({ cls: "synch-logs-paused-message" });
    const dotEl = messageWrap.createSpan({ cls: "synch-logs-paused-dot" });
    dotEl.setAttribute("aria-hidden", "true");
    this.pausedBannerTextEl = messageWrap.createSpan();

    const jumpButton = bannerEl.createEl("button", {
      cls: "synch-logs-jump-btn",
      text: t("diagnostics.jumpToLatest"),
      attr: { type: "button" },
    });
    jumpButton.addEventListener("click", () => {
      this.resumeLiveUpdates();
    });

    this.pausedBannerEl = bannerEl;
  }

  private renderLogRows(): void {
    const listEl = this.listEl;
    if (!listEl) {
      return;
    }

    const filtered = this.getFilteredRecords();
    const total = this.displayedSnapshot.count;
    this.updateMatchCount(filtered.length, total);

    listEl.empty();

    if (filtered.length === 0) {
      listEl.createEl("p", {
        cls: "synch-logs-no-matches",
        text: t("diagnostics.noMatches"),
      });
      return;
    }

    for (const record of filtered) {
      this.renderLogRow(listEl, record);
    }
  }

  private renderLogRow(container: HTMLElement, record: SyncDiagnosticRecord): void {
    const rowEl = container.createDiv({ cls: "synch-log-row" });

    const timeEl = rowEl.createSpan({
      cls: "synch-log-time",
      text: formatLogTimestamp(record.timestamp),
    });
    timeEl.setAttribute("title", record.timestamp);

    rowEl.createSpan({
      cls: `synch-log-badge synch-log-badge-${record.level}`,
      text: record.level.toUpperCase(),
    });

    const bodyEl = rowEl.createDiv({ cls: "synch-log-body" });
    bodyEl.createSpan({ cls: "synch-log-event", text: record.event });

    const summary = formatRecordDetailsSummary(record);
    if (summary.path) {
      bodyEl.createSpan({ cls: "synch-log-sep", text: " — " });
      bodyEl.createSpan({ cls: "synch-log-path", text: summary.path });
    }
    if (summary.detailsText) {
      bodyEl.createSpan({
        cls: "synch-log-details",
        text: summary.path ? ` (${summary.detailsText})` : ` — ${summary.detailsText}`,
      });
    }
  }

  private renderActions(hasLogs: boolean): void {
    const actions = new Setting(this.contentEl);
    actions.settingEl.addClass("synch-diagnostics-actions");
    actions.settingEl.addClass("synch-logs-actions");

    if (hasLogs) {
      actions.addButton((button) => {
        button.buttonEl.addClass("synch-logs-clear-btn");
        return button.setButtonText(t("diagnostics.clear")).onClick(async () => {
          try {
            await this.options.clearSyncLogs();
            new Notice(t("diagnostics.cleared"));
            this.announcer?.polite(t("diagnostics.cleared"), { repeat: true });
          } catch {
            new Notice(t("diagnostics.clearFailed"));
            this.announcer?.assertive(t("diagnostics.clearFailed"), { repeat: true });
          }
        });
      });

      actions.addButton((button) =>
        button.setButtonText(t("diagnostics.export")).onClick(() => {
          const isFiltered = this.isFilterActive();
          const exportText = buildExportText(
            this.displayedSnapshot,
            this.getFilteredRecords(),
            isFiltered,
          );
          const ok = downloadTextFile(
            buildExportFilename(),
            exportText,
            this.contentEl.ownerDocument,
          );
          new Notice(ok ? t("diagnostics.exported") : t("diagnostics.exportFailed"));
          if (ok) {
            this.announcer?.polite(t("diagnostics.exported"), { repeat: true });
          } else {
            this.announcer?.assertive(t("diagnostics.exportFailed"), { repeat: true });
          }
        }),
      );

      actions.addButton((button) =>
        button
          .setButtonText(t("diagnostics.copy"))
          .setCta()
          .onClick(async () => {
            const copied = await copyReport(this.options.getSyncLogs().text, null, {
              copied: t("diagnostics.copied"),
              copyFailed: t("diagnostics.copyFailed"),
            });
            if (copied) {
              this.announcer?.polite(t("diagnostics.copied"), { repeat: true });
            } else {
              this.announcer?.assertive(t("diagnostics.copyFailed"), { repeat: true });
            }
          }),
      );
    }

    actions.addButton((button) =>
      button.setButtonText(t("close")).onClick(() => {
        this.close();
      }),
    );
  }

  private updateClearSearchButton(): void {
    if (!this.clearSearchButtonEl) {
      return;
    }
    if (this.query.length > 0) {
      this.clearSearchButtonEl.removeClass("is-hidden");
    } else {
      this.clearSearchButtonEl.addClass("is-hidden");
    }
  }

  private updateFilterButtons(): void {
    for (const [id, button] of this.filterButtons) {
      if (id === this.filter) {
        button.addClass("is-active");
        button.setAttribute("aria-pressed", "true");
      } else {
        button.removeClass("is-active");
        button.setAttribute("aria-pressed", "false");
      }
    }
  }

  private updateMatchCount(shown: number, total: number): void {
    if (!this.countEl) {
      return;
    }
    this.countEl.setText(
      this.isFilterActive()
        ? t("diagnostics.matchCount", { shown, total })
        : t("diagnostics.totalCount", { count: total }),
    );
  }

  private updatePausedControls(): void {
    if (this.pauseButtonEl && this.pauseButtonIconEl && this.pauseButtonLabelEl) {
      setIcon(this.pauseButtonIconEl, this.paused ? "play" : "pause");
      this.pauseButtonLabelEl.setText(
        this.paused ? t("diagnostics.resume") : t("diagnostics.pause"),
      );
      this.pauseButtonEl.setAttribute("aria-pressed", String(this.paused));
      if (this.paused) {
        this.pauseButtonEl.addClass("is-paused");
      } else {
        this.pauseButtonEl.removeClass("is-paused");
      }
    }

    if (this.pausedBannerEl && this.pausedBannerTextEl) {
      if (this.paused) {
        this.pausedBannerEl.removeClass("is-hidden");
        this.pausedBannerTextEl.setText(
          this.bufferedCount > 0
            ? t("diagnostics.pausedBuffered", { count: this.bufferedCount })
            : t("diagnostics.pausedBanner"),
        );
      } else {
        this.pausedBannerEl.addClass("is-hidden");
      }
    }
  }

  private isScrolledToLatest(): boolean {
    const listEl = this.listEl;
    if (!listEl) {
      return true;
    }
    const scrollHeight = listEl.scrollHeight ?? 0;
    const clientHeight = listEl.clientHeight ?? 0;
    const scrollTop = listEl.scrollTop ?? 0;
    if (scrollHeight <= clientHeight) {
      return true;
    }
    return scrollHeight - scrollTop - clientHeight <= AUTO_SCROLL_THRESHOLD_PX;
  }

  private scrollToLatest(): void {
    const listEl = this.listEl;
    if (!listEl) {
      return;
    }
    const scrollHeight = listEl.scrollHeight ?? 0;
    const clientHeight = listEl.clientHeight ?? 0;
    listEl.scrollTop = Math.max(0, scrollHeight - clientHeight);
  }

  private handleListScroll(): void {
    if (!this.isScrolledToLatest()) {
      if (!this.paused) {
        this.paused = true;
        this.autoPaused = true;
        this.updatePausedControls();
      }
      return;
    }

    if (this.paused && this.autoPaused) {
      this.resumeLiveUpdates();
    }
  }

  private resumeLiveUpdates(): void {
    this.paused = false;
    this.autoPaused = false;
    this.bufferedCount = 0;

    const latest = this.options.getSyncLogs();
    this.displayedSnapshot = latest;
    if (latest.count === 0) {
      this.render();
      return;
    }
    if (this.renderedEmptyState || !this.listEl) {
      this.render();
    } else {
      this.renderLogRows();
      this.updatePausedControls();
    }
    this.scrollToLatest();
  }

  private refresh(): void {
    const latest = this.options.getSyncLogs();
    if (latest.count === 0) {
      this.displayedSnapshot = latest;
      this.paused = false;
      this.autoPaused = false;
      this.bufferedCount = 0;
      this.render();
      return;
    }

    if (this.renderedEmptyState || !this.listEl) {
      this.displayedSnapshot = latest;
      this.bufferedCount = 0;
      this.render();
      this.scrollToLatest();
      return;
    }

    if (this.paused) {
      this.bufferedCount = countBufferedRecords(this.displayedSnapshot.records, latest.records);
      this.updatePausedControls();
      return;
    }

    this.displayedSnapshot = latest;
    this.bufferedCount = 0;
    this.renderLogRows();
    this.scrollToLatest();
  }
}
