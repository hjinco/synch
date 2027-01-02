import { App, ConfirmationModal, Notice, Setting, type ToggleComponent } from "obsidian";

import type { ObsidianSyncDiagnostics } from "../../adapters/sync-diagnostics";
import { t } from "../../i18n";
import type { SynchSyncLogs, SyncLogRow, TraceExport } from "../contracts";
import { formatBytes } from "./format";
import { downloadTrace, searchLogs } from "./sync-logs-helpers";

type LogSource = Pick<ObsidianSyncDiagnostics,
  "recording" | "loadHistory" | "getSnapshot" | "prepareExport" | "clear" | "subscribe"
>;

function renderRow(container: HTMLElement, record: SyncLogRow, previous?: SyncLogRow) {
  const row = container.createEl("details", { cls: "synch-log-row" });
  if (previous && previous.details.session !== record.details.session) row.addClass("is-session-start");
  const summary = row.createEl("summary");
  summary.createSpan({ cls: "synch-log-position", text: record.position });
  summary.createSpan({ text: record.event });
  if (record.context) summary.createSpan({ cls: "synch-log-context", text: record.context });
  row.addEventListener("toggle", () => {
    if (row.open && !row.querySelector("pre")) {
      row.createEl("pre", { text: JSON.stringify(record.details, null, 2) });
    }
  });
}

export class SyncLogsModal extends ConfirmationModal {
  private unsubscribe?: () => void;
  private refreshTimer?: number;
  private preview?: TraceExport;
  private preparing = false;
  private revision = 0;
  private snapshot: SynchSyncLogs = { records: [] };
  private rendered: readonly SyncLogRow[] = [];
  private toggle!: ToggleComponent;
  private statusEl!: HTMLElement;
  private previewEl!: HTMLElement;
  private searchEl!: HTMLInputElement;
  private emptyEl!: HTMLElement;
  private listEl!: HTMLElement;

  constructor(
    app: App,
    private readonly logs: LogSource,
    private readonly setRecording: (enabled: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(t("diagnostics.header"));
    this.modalEl.addClass("synch-logs-modal");
    const { contentEl } = this;
    new Setting(contentEl)
      .setName(t("diagnostics.record"))
      .addToggle(toggle => {
        this.toggle = toggle.onChange(enabled => {
          this.setRecording(enabled);
          toggle.setValue(this.logs.recording);
        });
      });

    this.statusEl = contentEl.createDiv({ cls: "synch-logs-status" });
    this.previewEl = contentEl.createDiv({ cls: "synch-logs-preview" });
    const label = t("diagnostics.searchLabel");
    this.searchEl = contentEl.createEl("input", {
      cls: "synch-logs-search",
      attr: { type: "search", placeholder: label, "aria-label": label },
    });
    this.searchEl.value = "";
    this.searchEl.addEventListener("input", () => this.renderRows(true));
    this.emptyEl = contentEl.createEl("p", { cls: "synch-diagnostics-empty" });
    this.listEl = contentEl.createDiv({
      cls: "synch-logs-list", attr: { role: "log", "aria-live": "off" },
    });
    void this.logs.loadHistory();
    this.refresh(true);
    this.unsubscribe = this.logs.subscribe(() => {
      this.refreshTimer ??= window.setTimeout(() => {
        this.refreshTimer = undefined;
        this.refresh();
      }, 50);
    });
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.invalidatePreview();
    this.snapshot = { records: [] };
    this.rendered = [];
    this.listEl.empty();
    this.contentEl.empty();
  }

  private refresh(resetActions = false) {
    const latest = this.logs.getSnapshot();
    const reset = this.snapshot.generation !== latest.generation;
    const changed = this.snapshot.records !== latest.records;
    const hasLogs = latest.records.length > 0;
    if (reset || !hasLogs) {
      this.invalidatePreview();
      this.searchEl.value = "";
    }
    if (reset) this.rendered = [];
    const actionsChanged = reset || hasLogs !== (this.snapshot.records.length > 0);
    this.snapshot = latest;
    this.toggle.setValue(this.logs.recording);
    this.statusEl.setText([
      latest.degraded && t("diagnostics.degraded"),
      latest.startupOnly && t("diagnostics.startupOnly"),
      latest.partial && t("diagnostics.partial"),
    ].filter(Boolean).join(" · "));
    if (reset || changed) this.renderRows();
    if (resetActions || actionsChanged) this.renderActions();
  }

  private renderRows(searching = false) {
    const { records } = this.snapshot;
    const rows = searchLogs(records, this.searchEl.value);
    const list = this.listEl;
    const follow = !searching && list.scrollHeight - list.scrollTop - list.clientHeight <= 24;
    this.searchEl.hidden = !records.length;
    this.emptyEl.setText(rows.length ? "" : t(records.length ? "diagnostics.noMatches" : "diagnostics.empty"));
    list.hidden = !rows.length;

    // Live updates only evict a prefix and append a suffix. Keep expanded rows intact.
    const start = !searching && rows.length ? this.rendered.indexOf(rows[0]) : -1;
    if (start === -1) list.empty();
    else for (let i = 0; i < start; i++) list.firstElementChild?.remove();
    const retained = start === -1 ? 0 : this.rendered.length - start;
    for (let i = retained; i < rows.length; i++) renderRow(list, rows[i], rows[i - 1]);
    this.rendered = rows;
    if (searching) list.scrollTop = 0;
    else if (follow) list.scrollTop = list.scrollHeight;
  }

  private invalidatePreview() {
    this.revision++;
    this.preview = undefined;
    this.preparing = false;
    this.previewEl.empty();
  }

  private async export() {
    if (this.preparing) return;
    const revision = this.revision;
    this.preparing = true;
    try {
      if (this.preview) {
        const file = this.preview;
        const valid = await file.mayShare();
        if (this.revision !== revision) return;
        if (!valid || !file.current()) throw new Error("Trace was cleared");
        if (!await downloadTrace(file.bytes, this.contentEl.ownerDocument)) {
          throw new Error("Cannot save trace");
        }
        if (this.revision !== revision) return;
        this.preview = undefined;
      } else {
        const file = await this.logs.prepareExport();
        if (revision !== this.revision) return;
        if (!file.current()) throw new Error("Trace was cleared");
        this.preview = file;
      }
    } catch (error) {
      if (revision !== this.revision) return;
      this.preview = undefined;
      if (!(error instanceof Error && error.name === "AbortError")) new Notice(t("diagnostics.exportFailed"));
    } finally {
      if (revision === this.revision) {
        this.preparing = false;
        this.renderActions();
      }
    }
  }

  private renderActions(): void {
    const file = this.preview;
    this.previewEl.setText(file ? [
      file.memoryOnly ? t("diagnostics.memoryOnly") : !file.startupOnly && t("diagnostics.scope", { sessions: file.sessions }),
      file.gaps && t("diagnostics.gaps", { count: file.gaps }),
      formatBytes(file.bytes.byteLength),
      t("diagnostics.privacy"),
    ].filter(Boolean).join(" · ") : "");
    this.buttonContainerEl.empty();
    // A previous plugin version may have saved logs outside this view.
    this.addButton(button => {
      button.setSecondary();
      button.buttonEl.addClass("synch-logs-clear-btn");
      let confirmed = false;
      return button.setButtonText(t("diagnostics.clear")).onClick(async () => {
        if (!confirmed) {
          confirmed = true;
          button.setButtonText(t("diagnostics.confirmClear"));
          return true;
        }
        this.invalidatePreview();
        try {
          await this.logs.clear();
        } catch {
          new Notice(t("diagnostics.clearFailed"));
        }
        if (this.unsubscribe) this.refresh(true);
        return true;
      });
    });

    if (this.snapshot.records.length) {
      if (file?.memoryOnly) {
        this.addButton(button => button.setButtonText(t("diagnostics.retryHistory")).onClick(async () => {
          if (this.preparing) return true;
          this.preview = undefined;
          await this.export();
          return true;
        }));
      }
      this.addButton(button =>
        button.setButtonText(file ? t("diagnostics.save") : t("diagnostics.export")).setCta()
          .onClick(async () => {
            await this.export();
            return true;
          }),
      );
    }
    this.addCancelButton(t("close"));
  }
}
