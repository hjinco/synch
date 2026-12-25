import { App, Modal, Notice, Setting, type ButtonComponent, type ToggleComponent } from "obsidian";

import { t } from "../../../i18n";
import type {
  SynchDeletedFileCursor,
  SynchDeletedFilesPage,
  SynchDeletedFilesPurgeResult,
  SynchDeletedFile,
  SynchDeletedFilesRestoreResult,
  SynchVersionPreview,
} from "../../contracts";
import { openConfirmModal } from "../../modals/confirm-modal";
import { LiveRegionAnnouncer } from "../../live-region";
import { FOCUS_KEY_ATTR, isFocusInside, withPreservedFocus } from "../../focus";
import { VersionPreviewModal } from "../../version-history/version-preview-modal";
import { formatDeletedFileTimestamp } from "../format";

const DELETED_FILES_PAGE_SIZE = 25;
const MAX_DELETED_FILES_RESTORE_SELECTION = 100;

interface DeletedFileRowControls {
  previewButton: ButtonComponent;
  toggle: ToggleComponent;
}

export class DeletedFilesModal extends Modal {
  private readonly selectedEntryIds = new Set<string>();
  private readonly rowControls = new Map<string, DeletedFileRowControls>();
  private deletedFiles: SynchDeletedFile[] = [];
  private nextBefore: SynchDeletedFileCursor | null = null;
  private hasMore = false;
  private loading = false;
  private loadingMore = false;
  private requestId = 0;
  private previewingEntryId: string | null = null;
  private error: string | null = null;
  private restoreErrors: string[] = [];
  private announcer: LiveRegionAnnouncer | null = null;
  private pendingFocusKey: string | null = null;

  private errorEl!: HTMLElement;
  private hintRowEl!: HTMLElement;
  private selectAllSettingEl!: HTMLElement;
  private selectAllToggle!: ToggleComponent;
  private listEl!: HTMLElement;
  private loadMoreSetting: Setting | null = null;
  private loadMoreButton: ButtonComponent | null = null;
  private refreshButton!: ButtonComponent;
  private restoreButton!: ButtonComponent;
  private purgeButton!: ButtonComponent;

  constructor(
    app: App,
    private readonly options: {
      listDeletedFiles: (
        before: SynchDeletedFileCursor | null,
        limit: number,
      ) => Promise<SynchDeletedFilesPage>;
      previewDeletedFile: (
        entryId: string,
        fallbackPath: string,
      ) => Promise<SynchVersionPreview>;
      restoreDeletedFiles: (
        files: SynchDeletedFile[],
      ) => Promise<SynchDeletedFilesRestoreResult>;
      purgeDeletedFiles: (
        files: SynchDeletedFile[],
      ) => Promise<SynchDeletedFilesPurgeResult>;
    },
  ) {
    super(app);
  }

  onOpen(): void {
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.modalEl);
    this.mountLayout();
    void this.loadDeletedFiles();
  }

  onClose(): void {
    this.requestId++;
    this.announcer?.destroy();
    this.announcer = null;
    this.rowControls.clear();
    this.loadMoreSetting = null;
    this.loadMoreButton = null;
    this.contentEl.empty();
  }

  private mountLayout(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("synch-deleted-files-modal");

    const headerEl = contentEl.createDiv({
      cls: "synch-deleted-files-header",
    });
    this.listEl = contentEl.createDiv({
      cls: "synch-deleted-files-list",
    });
    const footerEl = contentEl.createDiv({
      cls: "synch-deleted-files-footer",
    });

    const heading = new Setting(headerEl).setName(t("deleted.header")).setHeading();
    heading.settingEl.setAttribute("tabindex", "-1");
    heading.settingEl.setAttribute(FOCUS_KEY_ATTR, "deleted:heading");
    this.errorEl = headerEl.createEl("p", {
      cls: "synch-modal-error",
    });
    this.errorEl.hidden = true;

    this.hintRowEl = headerEl.createDiv({
      cls: "synch-deleted-files-hint-row",
    });
    this.hintRowEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("deleted.hint"),
    });
    const selectAll = new Setting(this.hintRowEl).setName("Select all");
    selectAll.settingEl.addClass("synch-deleted-files-select-all");
    selectAll.addToggle((toggle) => {
      this.selectAllToggle = toggle;
      toggle.toggleEl.setAttribute(FOCUS_KEY_ATTR, "deleted:select-all");
      toggle.onChange((value) => {
        this.handleSelectAllToggle(value);
      });
    });
    this.selectAllSettingEl = selectAll.settingEl;
    this.selectAllSettingEl.hidden = true;

    const actions = new Setting(footerEl);
    actions.settingEl.addClass("synch-deleted-files-actions");
    actions
      .addButton((button) => {
        this.refreshButton = button;
        button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:refresh");
        button.setButtonText(t("refresh")).onClick(() => {
          this.pendingFocusKey = "deleted:refresh";
          void this.loadDeletedFiles();
        });
      })
      .addButton((button) => {
        this.restoreButton = button;
        button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:restore");
        button
          .setButtonText(t("deleted.restoreSelected"))
          .setCta()
          .onClick(() => {
            void this.restoreSelected();
          });
      })
      .addButton((button) => {
        this.purgeButton = button;
        button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:purge");
        button
          .setButtonText(t("deleted.purgeSelected"))
          .setDestructive()
          .onClick(() => {
            void this.purgeSelected();
          });
      })
      .addButton((button) => {
        button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:close");
        button.setButtonText(t("close")).onClick(() => {
          this.close();
        });
      });

    this.syncHeader();
    this.syncFooter();
  }
  private async loadDeletedFiles(restoreErrors: string[] = []): Promise<void> {
    const requestId = ++this.requestId;
    this.restoreErrors = restoreErrors;
    this.deletedFiles = [];
    this.nextBefore = null;
    this.hasMore = false;
    this.loadingMore = false;
    this.loading = true;
    this.error = null;
    this.renderList();
    this.syncHeader();
    this.syncFooter();

    try {
      const page = await this.options.listDeletedFiles(
        null,
        DELETED_FILES_PAGE_SIZE,
      );
      if (requestId !== this.requestId) {
        return;
      }
      this.deletedFiles = page.files;
      this.hasMore = page.hasMore;
      this.nextBefore = page.nextBefore;
      for (const entryId of this.selectedEntryIds) {
        if (!this.deletedFiles.some((file) => file.entryId === entryId)) {
          this.selectedEntryIds.delete(entryId);
        }
      }
    } catch (error) {
      if (requestId !== this.requestId) {
        return;
      }
      this.deletedFiles = [];
      this.selectedEntryIds.clear();
      this.hasMore = false;
      this.nextBefore = null;
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (requestId === this.requestId) {
        this.loading = false;
        const targetKey = this.pendingFocusKey;
        this.pendingFocusKey = null;
        withPreservedFocus(
          this.contentEl,
          () => {
            this.renderList();
            this.syncHeader();
            this.syncSelectionState();
          },
          {
            rowSelector: ".synch-deleted-files-row",
            scrollSelector: ".synch-deleted-files-list",
            fallbackSelector: [
              `[${FOCUS_KEY_ATTR}="deleted:refresh"]`,
              `[${FOCUS_KEY_ATTR}="deleted:heading"]`,
              `[${FOCUS_KEY_ATTR}="deleted:close"]`,
            ],
            targetKey,
          },
        );
      }
    }
  }

  private async loadMoreDeletedFiles(): Promise<void> {
    if (!this.hasMore || this.loading || this.loadingMore) {
      return;
    }

    const requestId = this.requestId;
    const before = this.nextBefore;
    const hadFocus = isFocusInside(this.contentEl);
    this.loadingMore = true;
    this.error = null;
    this.syncHeader();
    this.syncLoadMoreButton();

    let firstNewEntryId: string | null = null;
    try {
      const page = await this.options.listDeletedFiles(
        before,
        DELETED_FILES_PAGE_SIZE,
      );
      if (requestId !== this.requestId) {
        return;
      }
      firstNewEntryId = page.files[0]?.entryId ?? null;
      this.deletedFiles = [...this.deletedFiles, ...page.files];
      this.hasMore = page.hasMore;
      this.nextBefore = page.nextBefore;
      this.appendDeletedFileRows(page.files);
    } catch (error) {
      if (requestId !== this.requestId) {
        return;
      }
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (requestId === this.requestId) {
        this.loadingMore = false;
        this.syncHeader();
        this.syncLoadMoreButton();
        this.syncSelectionState();
        if (hadFocus) {
          const targetButton =
            (firstNewEntryId !== null
              ? this.rowControls.get(firstNewEntryId)?.previewButton.buttonEl
              : undefined) ??
            this.loadMoreButton?.buttonEl ??
            this.refreshButton?.buttonEl;
          if (targetButton && typeof targetButton.focus === "function") {
            targetButton.focus({ preventScroll: true });
          }
        }
      }
    }
  }

  private renderList(): void {
    this.listEl.empty();
    this.rowControls.clear();
    this.loadMoreSetting = null;
    this.loadMoreButton = null;

    if (!this.loading) {
      for (const text of this.restoreErrors) {
        this.listEl.createEl("p", { cls: "synch-modal-error", text });
      }
    }

    const assertiveErrors = [
      ...(this.error ? [this.error] : []),
      ...(!this.loading ? this.restoreErrors : []),
    ];
    if (assertiveErrors.length > 0) {
      this.announcer?.assertive(assertiveErrors.join(" "));
    }

    if (this.loading) {
      const loadingText = t("deleted.loading");
      this.listEl.createEl("p", {
        cls: "synch-modal-empty",
        text: loadingText,
      });
      this.announcer?.polite(loadingText);
      return;
    }

    if (!this.error && !this.hasMore && this.deletedFiles.length === 0) {
      const emptyText = t("deleted.empty");
      this.listEl.createEl("p", {
        cls: "synch-modal-empty",
        text: emptyText,
      });
      this.announcer?.polite(emptyText);
      return;
    }

    for (const file of this.deletedFiles) {
      this.appendFileRow(file);
    }
    if (this.hasMore) {
      this.appendLoadMoreControl();
    }
  }

  private appendDeletedFileRows(files: SynchDeletedFile[]): void {
    this.removeLoadMoreControl();
    for (const file of files) {
      if (!this.rowControls.has(file.entryId)) {
        this.appendFileRow(file);
      }
    }
    if (this.hasMore) {
      this.appendLoadMoreControl();
    }
  }

  private appendFileRow(file: SynchDeletedFile): void {
    const previewing = this.previewingEntryId === file.entryId;
    const selected = this.selectedEntryIds.has(file.entryId);
    const setting = new Setting(this.listEl)
      .setName(file.path)
      .setDesc(
        t("deleted.deletedAt", {
          deletedAt: formatDeletedFileTimestamp(file.deletedAt),
        }),
      );
    setting.settingEl.addClass("synch-deleted-files-row");

    let previewButton!: ButtonComponent;
    setting.addButton((button) => {
      previewButton = button;
      button.buttonEl.setAttribute(
        FOCUS_KEY_ATTR,
        `deleted:preview:${file.entryId}`,
      );
      button
        .setButtonText(previewing ? t("preview.loading") : t("preview"))
        .setDisabled(this.loading || previewing)
        .onClick(() => {
          void this.previewDeletedFile(file);
        });
    });

    let toggleControl!: ToggleComponent;
    setting.addToggle((toggle) => {
      toggleControl = toggle;
      toggle.toggleEl.setAttribute(
        FOCUS_KEY_ATTR,
        `deleted:toggle:${file.entryId}`,
      );
      toggle
        .setValue(selected)
        .setDisabled(
          this.loading ||
            (!selected &&
              this.selectedEntryIds.size >= MAX_DELETED_FILES_RESTORE_SELECTION),
        )
        .onChange((value) => {
          this.handleRowToggle(file.entryId, value);
        });
    });

    this.rowControls.set(file.entryId, {
      previewButton,
      toggle: toggleControl,
    });
  }

  private appendLoadMoreControl(): void {
    const loadMore = new Setting(this.listEl);
    loadMore.settingEl.addClass("synch-deleted-files-load-more");
    loadMore.addButton((button) => {
      this.loadMoreButton = button;
      button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:load-more");
      button
        .setButtonText(this.loadingMore ? t("loading") : t("loadMore"))
        .setDisabled(this.loading || this.loadingMore)
        .onClick(() => {
          void this.loadMoreDeletedFiles();
        });
    });
    this.loadMoreSetting = loadMore;
  }

  private removeLoadMoreControl(): void {
    this.loadMoreSetting?.settingEl.remove();
    this.loadMoreSetting = null;
    this.loadMoreButton = null;
  }

  private syncHeader(): void {
    if (this.error) {
      this.errorEl.setText(this.error);
      this.errorEl.hidden = false;
      this.hintRowEl.hidden = true;
      this.announcer?.assertive(this.error);
      return;
    }

    this.errorEl.setText("");
    this.errorEl.hidden = true;
    this.hintRowEl.hidden = false;
    this.selectAllSettingEl.hidden = this.deletedFiles.length === 0;

    const allLoadedSelected =
      this.deletedFiles.length > 0 &&
      this.deletedFiles.every((file) =>
        this.selectedEntryIds.has(file.entryId),
      );
    this.selectAllToggle
      .setValue(allLoadedSelected)
      .setDisabled(this.loading);
  }

  private syncLoadMoreButton(): void {
    if (!this.loadMoreButton) {
      return;
    }
    this.loadMoreButton
      .setButtonText(this.loadingMore ? t("loading") : t("loadMore"))
      .setDisabled(this.loading || this.loadingMore);
  }

  private syncSelectionState(): void {
    const atLimit =
      this.selectedEntryIds.size >= MAX_DELETED_FILES_RESTORE_SELECTION;
    for (const [entryId, controls] of this.rowControls) {
      const selected = this.selectedEntryIds.has(entryId);
      controls.toggle
        .setValue(selected)
        .setDisabled(this.loading || (!selected && atLimit));
    }

    const allLoadedSelected =
      this.deletedFiles.length > 0 &&
      this.deletedFiles.every((file) =>
        this.selectedEntryIds.has(file.entryId),
      );
    this.selectAllToggle
      .setValue(allLoadedSelected)
      .setDisabled(this.loading);
    this.syncFooter();
  }

  private syncFooter(): void {
    const selectedCount = this.selectedEntryIds.size;
    this.refreshButton.setDisabled(this.loading);
    this.restoreButton
      .setButtonText(
        selectedCount > 0
          ? t("deleted.restoreSelectedCount", { count: selectedCount })
          : t("deleted.restoreSelected"),
      )
      .setDisabled(this.loading || selectedCount === 0);
    this.purgeButton
      .setButtonText(
        selectedCount > 0
          ? t("deleted.purgeSelectedCount", { count: selectedCount })
          : t("deleted.purgeSelected"),
      )
      .setDisabled(this.loading || selectedCount === 0);
  }

  private syncPreviewButton(entryId: string): void {
    const controls = this.rowControls.get(entryId);
    if (!controls) {
      return;
    }
    const previewing = this.previewingEntryId === entryId;
    controls.previewButton
      .setButtonText(previewing ? t("preview.loading") : t("preview"))
      .setDisabled(this.loading || previewing);
  }

  private handleSelectAllToggle(value: boolean): void {
    for (const file of this.deletedFiles) {
      if (value) {
        if (this.selectedEntryIds.has(file.entryId)) {
          continue;
        }
        if (
          this.selectedEntryIds.size >= MAX_DELETED_FILES_RESTORE_SELECTION
        ) {
          this.showRestoreSelectionLimitNotice();
          break;
        }
        this.selectedEntryIds.add(file.entryId);
      } else {
        this.selectedEntryIds.delete(file.entryId);
      }
    }
    this.syncSelectionState();
  }

  private handleRowToggle(entryId: string, value: boolean): void {
    if (value) {
      if (
        !this.selectedEntryIds.has(entryId) &&
        this.selectedEntryIds.size >= MAX_DELETED_FILES_RESTORE_SELECTION
      ) {
        this.showRestoreSelectionLimitNotice();
        this.syncSelectionState();
        return;
      }
      this.selectedEntryIds.add(entryId);
    } else {
      this.selectedEntryIds.delete(entryId);
    }
    this.syncSelectionState();
  }

  private async restoreSelected(): Promise<void> {
    const selectedFiles = this.deletedFiles.filter((file) =>
      this.selectedEntryIds.has(file.entryId),
    );
    if (selectedFiles.length === 0) {
      return;
    }

    this.loading = true;
    this.renderList();
    this.syncHeader();
    this.syncFooter();

    let result: SynchDeletedFilesRestoreResult;
    try {
      result = await this.options.restoreDeletedFiles(selectedFiles);
    } catch (error) {
      new Notice(
        t("deleted.failed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      await this.loadDeletedFiles();
      return;
    }

    // A file may disappear from the refreshed list after server acceptance.
    // Keep its selected path with the local installation error.
    const failures = new Map(
      result.failures.map(({ entryId, message }) => [entryId, message]),
    );
    const restoreErrors: string[] = [];
    for (const file of selectedFiles) {
      const reason = failures.get(file.entryId);
      if (reason === undefined) {
        this.selectedEntryIds.delete(file.entryId);
      } else {
        restoreErrors.push(`${file.path} — ${reason || t("deleted.failedCount", { count: 1 })}`);
      }
    }

    const failed = result.failures.length;
    const restored = result.restored;
    const parts = [t("deleted.restoredCount", { count: restored })];
    if (failed > 0) {
      parts.push(t("deleted.failedCount", { count: failed }));
    }
    new Notice(t("deleted.finished", { summary: parts.join(", ") }));
    await this.loadDeletedFiles(restoreErrors);
  }

  private async purgeSelected(): Promise<void> {
    const selectedFiles = this.deletedFiles.filter((file) =>
      this.selectedEntryIds.has(file.entryId),
    );
    if (selectedFiles.length === 0) {
      return;
    }

    const confirmed = await openConfirmModal(
      this.app,
      t("deleted.purgeConfirm", { count: selectedFiles.length }),
      t("deleted.purgeSelected"),
    );
    if (!confirmed) {
      return;
    }

    this.loading = true;
    this.renderList();
    this.syncHeader();
    this.syncFooter();

    let result: SynchDeletedFilesPurgeResult;
    try {
      result = await this.options.purgeDeletedFiles(selectedFiles);
    } catch (error) {
      new Notice(
        t("deleted.purgeFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      await this.loadDeletedFiles();
      return;
    }

    const failedEntryIds = new Set(
      result.failures.map((failure) => failure.entryId),
    );
    for (const file of selectedFiles) {
      if (!failedEntryIds.has(file.entryId)) {
        this.selectedEntryIds.delete(file.entryId);
      }
    }

    const failed = result.failures.length;
    const purged = result.purged;
    const parts = [t("deleted.purgedCount", { count: purged })];
    if (failed > 0) {
      parts.push(t("deleted.failedCount", { count: failed }));
    }
    new Notice(t("deleted.purgeFinished", { summary: parts.join(", ") }));
    await this.loadDeletedFiles();
  }

  private showRestoreSelectionLimitNotice(): void {
    new Notice(
      t("deleted.restoreLimit", { count: MAX_DELETED_FILES_RESTORE_SELECTION }),
    );
  }

  private async previewDeletedFile(file: SynchDeletedFile): Promise<void> {
    if (this.previewingEntryId !== null) {
      return;
    }

    this.previewingEntryId = file.entryId;
    this.syncPreviewButton(file.entryId);

    try {
      const preview = await this.options.previewDeletedFile(file.entryId, file.path);
      new VersionPreviewModal(this.app, preview).open();
    } catch (error) {
      new Notice(
        t("deleted.previewFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      this.previewingEntryId = null;
      this.syncPreviewButton(file.entryId);
    }
  }
}
