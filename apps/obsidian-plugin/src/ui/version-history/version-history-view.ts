import { ItemView, Notice, Setting, type WorkspaceLeaf } from "obsidian";

import { t } from "../../i18n";
import type {
  SynchEntryVersion,
  SynchEntryVersionCursor,
  SynchEntryVersionsPage,
  SynchVersionPreview,
} from "../contracts";
import { openConfirmModal } from "../modals/confirm-modal";
import { LiveRegionAnnouncer } from "../live-region";
import { formatBytes } from "../settings/format";
import { FOCUS_KEY_ATTR, withPreservedFocus } from "../focus";
import { VersionPreviewModal } from "./version-preview-modal";

export const SYNCH_VERSION_HISTORY_VIEW_TYPE = "synch-version-history";
const HISTORY_PAGE_SIZE = 25;

export type HistoryRequestSource = "automatic" | "manual";

export type VersionHistoryViewState =
  | { status: "waiting_for_store" }
  | {
      status: "paused" | "not_connected" | "no_active_file" | "not_syncable" | "not_synced";
      path?: string;
      message: string;
    }
  | ({
      status: "ready";
    } & SynchEntryVersionsPage);

export interface VersionHistoryViewController {
  listActiveFileVersions(
    before: SynchEntryVersionCursor | null,
    limit: number,
    source: HistoryRequestSource,
  ): Promise<VersionHistoryViewState>;
  previewActiveFileVersion(versionId: string): Promise<SynchVersionPreview>;
  restoreActiveFileVersion(versionId: string): Promise<void>;
}

export class SynchVersionHistoryView extends ItemView {
  private requestId = 0;
  private loading = false;
  private previewingVersionId: string | null = null;
  private pendingRefresh = false;
  private closed = false;
  private state: VersionHistoryViewState | null = null;
  private versions: SynchEntryVersion[] = [];
  private nextBefore: SynchEntryVersionCursor | null = null;
  private loadError = false;
  private announcer: LiveRegionAnnouncer | null = null;
  private pendingFocusKey: string | null = null;
  private readonly previewButtons = new Map<string, HTMLButtonElement>();

  constructor(
    leaf: WorkspaceLeaf,
    private readonly controller: VersionHistoryViewController,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return SYNCH_VERSION_HISTORY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return t("version.displayText");
  }

  getIcon(): string {
    return "history";
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.containerEl);
    await this.refresh();
  }

  onClose(): Promise<void> {
    this.closed = true;
    this.requestId++;
    this.loading = false;
    this.pendingRefresh = false;
    this.announcer?.destroy();
    this.announcer = null;
    return Promise.resolve();
  }

  markRefreshPending(): void {
    if (!this.closed) {
      this.pendingRefresh = true;
    }
  }

  async refreshIfNeeded(activeFilePath?: string | null): Promise<void> {
    if (this.closed || !this.containerEl.isShown()) {
      return;
    }
    const needsRefresh =
      this.pendingRefresh ||
      (!this.loading && (
        this.state === null ||
        (activeFilePath !== undefined && this.hasStaleFilePath(activeFilePath))
      ));
    if (!needsRefresh) {
      return;
    }
    await this.refresh("automatic");
  }
  async refresh(source: HistoryRequestSource = "automatic"): Promise<void> {
    if (this.closed) {
      return;
    }
    if (source === "automatic" && !this.containerEl.isShown()) {
      this.pendingRefresh = true;
      return;
    }
    this.pendingRefresh = false;
    this.versions = [];
    this.nextBefore = null;
    this.pendingFocusKey = source === "manual" ? "history:refresh" : null;
    await this.loadPage(null, source);
  }

  private hasStaleFilePath(activeFilePath: string | null): boolean {
    if (!this.state) {
      return false;
    }
    if (
      this.state.status === "ready" ||
      this.state.status === "not_syncable" ||
      this.state.status === "not_synced"
    ) {
      return this.state.path !== activeFilePath;
    }
    if (this.state.status === "no_active_file") {
      return activeFilePath !== null;
    }
    return false;
  }

  private async loadPage(before: SynchEntryVersionCursor | null, source: HistoryRequestSource): Promise<void> {
    const requestId = ++this.requestId;
    this.loading = true;
    this.render();

    try {
      const state = await this.controller.listActiveFileVersions(
        before,
        HISTORY_PAGE_SIZE,
        source,
      );
      if (requestId !== this.requestId) {
        return;
      }

      this.loadError = false;
      this.state = state;
      if (state.status === "ready") {
        this.versions = before ? [...this.versions, ...state.versions] : state.versions;
        this.nextBefore = state.nextBefore;
        if (before !== null) {
          const firstNew = state.versions[0];
          this.pendingFocusKey =
            firstNew !== undefined
              ? `history:preview:${firstNew.versionId}`
              : this.nextBefore
                ? "history:load-more"
                : "history:refresh";
        }
      } else {
        this.versions = [];
        this.nextBefore = null;
      }
    } catch (error) {
      if (requestId !== this.requestId) {
        return;
      }
      this.loadError = true;
      this.state = {
        status: "not_connected",
        message: error instanceof Error ? error.message : String(error),
      };
      this.versions = [];
      this.nextBefore = null;
    } finally {
      if (requestId === this.requestId) {
        this.loading = false;
        this.render();
      }
    }
  }

  private render(): void {
    const root = this.contentEl;
    const targetKey = this.loading ? null : this.pendingFocusKey;
    if (!this.loading) {
      this.pendingFocusKey = null;
    }

    withPreservedFocus(
      root,
      () => {
        root.empty();
        root.addClass("synch-history-view");
        this.previewButtons.clear();

        const heading = new Setting(root).setName(t("version.header")).setHeading();
        heading.settingEl.setAttribute("tabindex", "-1");
        heading.settingEl.setAttribute(FOCUS_KEY_ATTR, "history:heading");

        if ((this.loading && !this.state) || this.state?.status === "waiting_for_store") {
          const loadingText = t("version.loadingHistory");
          root.createEl("p", {
            text: loadingText,
            cls: "synch-history-muted",
          });
          this.announcer?.polite(loadingText);
          return;
        }

        if (!this.state) {
          const openFileText = t("version.openSyncedFile");
          root.createEl("p", {
            text: openFileText,
            cls: "synch-history-muted",
          });
          this.announcer?.polite(openFileText);
          return;
        }

        if (this.state.status !== "ready") {
          if (this.state.path) {
            root.createDiv({
              text: this.state.path,
              cls: "synch-history-path",
            });
          }
          root.createEl("p", {
            text: this.state.message,
            cls: "synch-history-muted",
          });
          if (this.loadError) {
            this.announcer?.assertive(this.state.message);
          } else {
            this.announcer?.polite(this.state.message);
          }
          this.renderRefreshButton(root);
          return;
        }

        root.createDiv({
          text: this.state.path,
          cls: "synch-history-path",
        });
        if (this.state.dirty) {
          const dirtyText = t("version.dirty");
          root.createEl("p", {
            text: dirtyText,
            cls: "synch-history-warning",
          });
          this.announcer?.assertive(dirtyText);
        }

        if (this.versions.length === 0) {
          const statusText = this.loading ? t("version.loadingHistory") : t("version.empty");
          root.createEl("p", {
            text: statusText,
            cls: "synch-history-muted",
          });
          this.announcer?.polite(statusText);
          this.renderRefreshButton(root);
          return;
        }

        const list = root.createDiv({ cls: "synch-history-list" });
        for (const version of this.versions) {
          this.renderVersionRow(list, version, this.state.dirty);
        }

        const actions = root.createDiv({ cls: "synch-history-actions" });
        if (this.nextBefore) {
          const more = actions.createEl("button", {
            text: this.loading ? t("loading") : t("loadMore"),
            cls: "mod-cta",
            attr: { [FOCUS_KEY_ATTR]: "history:load-more" },
          });
          more.disabled = this.loading;
          more.addEventListener("click", () => {
            void this.loadPage(this.nextBefore, "manual");
          });
        }
        this.renderRefreshButton(actions);
      },
      {
        rowSelector: ".synch-history-row",
        fallbackSelector: [
          `[${FOCUS_KEY_ATTR}="history:refresh"]`,
          `[${FOCUS_KEY_ATTR}="history:heading"]`,
        ],
        targetKey,
      },
    );
  }

  private renderVersionRow(
    container: HTMLElement,
    version: SynchEntryVersion,
    restoreDisabled: boolean,
  ): void {
    const row = container.createDiv({ cls: "synch-history-row" });
    const main = row.createDiv({ cls: "synch-history-row-main" });
    main.createDiv({
      text: formatCapturedAt(version.capturedAt),
      cls: "synch-history-row-title",
    });
    main.createDiv({
      text: formatRowMeta(version),
      cls: "synch-history-row-meta",
    });

    const buttons = row.createDiv({ cls: "synch-history-row-actions" });
    const previewing = this.previewingVersionId === version.versionId;
    const preview = buttons.createEl("button", {
      text: previewing ? t("preview.loading") : t("preview"),
      cls: "synch-history-preview",
      attr: { [FOCUS_KEY_ATTR]: `history:preview:${version.versionId}` },
    });
    preview.disabled = this.loading || previewing;
    preview.addEventListener("click", () => {
      void this.previewVersion(version);
    });
    this.previewButtons.set(version.versionId, preview);

    const button = buttons.createEl("button", {
      text: restoreDisabled ? t("version.syncFirst") : restoreAction(version),
      cls: "synch-history-restore",
      attr: { [FOCUS_KEY_ATTR]: `history:restore:${version.versionId}` },
    });
    button.disabled = restoreDisabled || this.loading;
    button.addEventListener("click", () => {
      void this.restoreVersion(version);
    });
  }

  private renderRefreshButton(container: HTMLElement): void {
    const refresh = container.createEl("button", {
      text: this.loading ? t("refreshing") : t("refresh"),
      cls: "synch-history-refresh",
      attr: { [FOCUS_KEY_ATTR]: "history:refresh" },
    });
    refresh.disabled = this.loading;
    refresh.addEventListener("click", () => {
      void this.refresh("manual");
    });
  }

  private async restoreVersion(version: SynchEntryVersion): Promise<boolean> {
    const deleted = version.op === "delete";
    const capturedAt = formatCapturedAt(version.capturedAt);
    const confirmed = await openConfirmModal(
      this.app,
      t(deleted ? "version.deleteConfirm" : "version.restoreConfirm", { capturedAt }),
      restoreAction(version),
    );
    if (!confirmed) {
      return false;
    }

    this.loading = true;
    this.render();
    try {
      await this.controller.restoreActiveFileVersion(version.versionId);
      new Notice(t(deleted ? "version.fileDeleted" : "version.restored"));
      await this.refresh("manual");
      return true;
    } catch (error) {
      new Notice(
        t("version.restoreFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      this.loading = false;
      this.render();
      return false;
    }
  }

  private syncPreviewButton(versionId: string): void {
    const preview = this.previewButtons.get(versionId);
    if (!preview) {
      return;
    }
    const previewing = this.previewingVersionId === versionId;
    preview.setText(previewing ? t("preview.loading") : t("preview"));
    preview.disabled = this.loading || previewing;
  }

  private async previewVersion(version: SynchEntryVersion): Promise<void> {
    if (this.previewingVersionId !== null) {
      return;
    }

    this.previewingVersionId = version.versionId;
    this.syncPreviewButton(version.versionId);

    try {
      const preview = await this.controller.previewActiveFileVersion(version.versionId);
      const restoreDisabled = this.state?.status === "ready" ? this.state.dirty : false;
      new VersionPreviewModal(this.app, preview, {
        onRestore: () => this.restoreVersion(version),
        restoreLabel: restoreDisabled ? t("version.syncFirst") : restoreAction(version),
        restoreDisabled,
        encryptedSizeBytes: version.encryptedSizeBytes,
      }).open();
    } catch (error) {
      new Notice(
        t("version.previewFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      this.previewingVersionId = null;
      this.syncPreviewButton(version.versionId);
    }
  }
}

function formatRowMeta(version: SynchEntryVersion): string {
  if (version.op === "delete") {
    return t("version.deletedState");
  }
  const parts = [formatReason(version.reason)];
  if (version.encryptedSizeBytes !== undefined) {
    parts.push(t("version.encryptedSize", { size: formatBytes(version.encryptedSizeBytes) }));
  }
  return parts.join(" · ");
}

function restoreAction(version: SynchEntryVersion): string {
  return t(version.op === "delete" ? "version.deleteFile" : "version.restore");
}

function formatCapturedAt(value: number): string {
  return new Date(value).toLocaleString();
}

function formatReason(reason: SynchEntryVersion["reason"]): string {
  if (reason === "before_delete") {
    return t("version.beforeDelete");
  }
  if (reason === "before_restore") {
    return t("version.beforeRestore");
  }
  if (reason === "manual") {
    return t("version.manual");
  }
  return "Auto";
}
