import { App, Modal, Notice, Setting } from "obsidian";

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
import { FOCUS_KEY_ATTR, withPreservedFocus } from "../../focus";
import { VersionPreviewModal } from "../../version-history/version-preview-modal";
import { formatDeletedFileTimestamp } from "../format";

const DELETED_FILES_PAGE_SIZE = 25;
const MAX_DELETED_FILES_RESTORE_SELECTION = 100;

export class DeletedFilesModal extends Modal {
  private readonly selectedEntryIds = new Set<string>();
  private deletedFiles: SynchDeletedFile[] = [];
  private nextBefore: SynchDeletedFileCursor | null = null;
  private hasMore = false;
  private loading = false;
  private previewingEntryId: string | null = null;
  private error: string | null = null;
  private restoreErrors: string[] = [];
  private announcer: LiveRegionAnnouncer | null = null;
  private pendingFocusKey: string | null = null;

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
    void this.loadDeletedFiles();
  }

  onClose(): void {
    this.announcer?.destroy();
    this.announcer = null;
    this.contentEl.empty();
  }

  private async loadDeletedFiles(restoreErrors: string[] = []): Promise<void> {
    this.restoreErrors = restoreErrors;
    this.deletedFiles = [];
    this.nextBefore = null;
    this.hasMore = false;
    await this.loadDeletedFilesPage(null);
  }

  private async loadMoreDeletedFiles(): Promise<void> {
    if (!this.hasMore || this.loading) {
      return;
    }
    await this.loadDeletedFilesPage(this.nextBefore);
  }

  private async loadDeletedFilesPage(
    before: SynchDeletedFileCursor | null,
  ): Promise<void> {
    this.loading = true;
    this.error = null;
    this.render();

    try {
      const page = await this.options.listDeletedFiles(
        before,
        DELETED_FILES_PAGE_SIZE,
      );
      this.deletedFiles =
        before === null ? page.files : [...this.deletedFiles, ...page.files];
      this.hasMore = page.hasMore;
      this.nextBefore = page.nextBefore;
      if (before !== null) {
        const firstNew = page.files[0];
        this.pendingFocusKey =
          firstNew !== undefined
            ? `deleted:preview:${firstNew.entryId}`
            : this.hasMore
              ? "deleted:load-more"
              : "deleted:refresh";
      }
      for (const entryId of this.selectedEntryIds) {
        if (!this.deletedFiles.some((file) => file.entryId === entryId)) {
          this.selectedEntryIds.delete(entryId);
        }
      }
    } catch (error) {
      if (before === null) {
        this.deletedFiles = [];
        this.selectedEntryIds.clear();
        this.hasMore = false;
        this.nextBefore = null;
      }
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private render(): void {
    const { contentEl } = this;
    const targetKey = this.loading ? null : this.pendingFocusKey;
    if (!this.loading) {
      this.pendingFocusKey = null;
    }

    withPreservedFocus(
      contentEl,
      () => {
        contentEl.empty();
        contentEl.addClass("synch-deleted-files-modal");
        const headerEl = contentEl.createDiv({
          cls: "synch-deleted-files-header",
        });
        const listEl = contentEl.createDiv({
          cls: "synch-deleted-files-list",
        });
        const footerEl = contentEl.createDiv({
          cls: "synch-deleted-files-footer",
        });
        const heading = new Setting(headerEl).setName(t("deleted.header")).setHeading();
        heading.settingEl.setAttribute("tabindex", "-1");
        heading.settingEl.setAttribute(FOCUS_KEY_ATTR, "deleted:heading");

        if (this.error) {
          headerEl.createEl("p", {
            cls: "synch-modal-error",
            text: this.error,
          });
        } else {
          const hintRowEl = headerEl.createDiv({
            cls: "synch-deleted-files-hint-row",
          });
          hintRowEl.createEl("p", {
            cls: "synch-modal-hint",
            text: t("deleted.hint"),
          });
          if (this.deletedFiles.length > 0) {
            const allLoadedSelected = this.deletedFiles.every((file) =>
              this.selectedEntryIds.has(file.entryId),
            );
            const selectAll = new Setting(hintRowEl).setName("Select all");
            selectAll.settingEl.addClass("synch-deleted-files-select-all");
            selectAll.addToggle((toggle) => {
              toggle.toggleEl.setAttribute(FOCUS_KEY_ATTR, "deleted:select-all");
              toggle
                .setValue(allLoadedSelected)
                .setDisabled(this.loading)
                .onChange((value) => {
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
                  this.render();
                });
            });
          }
        }

        if (!this.loading) {
          for (const text of this.restoreErrors) {
            listEl.createEl("p", { cls: "synch-modal-error", text });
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
          listEl.createEl("p", {
            cls: "synch-modal-empty",
            text: loadingText,
          });
          this.announcer?.polite(loadingText);
        } else if (!this.error && !this.hasMore && this.deletedFiles.length === 0) {
          const emptyText = t("deleted.empty");
          listEl.createEl("p", {
            cls: "synch-modal-empty",
            text: emptyText,
          });
          this.announcer?.polite(emptyText);
        } else {
          for (const file of this.deletedFiles) {
            const previewing = this.previewingEntryId === file.entryId;
            const setting = new Setting(listEl)
              .setName(file.path)
              .setDesc(
                t("deleted.deletedAt", {
                  deletedAt: formatDeletedFileTimestamp(file.deletedAt),
                }),
              );
            setting.settingEl.addClass("synch-deleted-files-row");
            setting.addButton((button) => {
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
            setting.addToggle((toggle) => {
              const selected = this.selectedEntryIds.has(file.entryId);
              toggle.toggleEl.setAttribute(
                FOCUS_KEY_ATTR,
                `deleted:toggle:${file.entryId}`,
              );
              toggle
                .setValue(selected)
                .setDisabled(
                  this.loading ||
                    (!selected &&
                      this.selectedEntryIds.size >=
                        MAX_DELETED_FILES_RESTORE_SELECTION),
                )
                .onChange((value) => {
                  if (value) {
                    if (
                      this.selectedEntryIds.size >= MAX_DELETED_FILES_RESTORE_SELECTION
                    ) {
                      this.showRestoreSelectionLimitNotice();
                      this.render();
                      return;
                    }
                    this.selectedEntryIds.add(file.entryId);
                  } else {
                    this.selectedEntryIds.delete(file.entryId);
                  }
                  this.render();
                });
            });
          }
          if (this.hasMore) {
            const loadMore = new Setting(listEl);
            loadMore.settingEl.addClass("synch-deleted-files-load-more");
            loadMore.addButton((button) => {
              button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:load-more");
              button
                .setButtonText(t("loadMore"))
                .setDisabled(this.loading)
                .onClick(() => {
                  void this.loadMoreDeletedFiles();
                });
            });
          }
        }

        const selectedCount = this.selectedEntryIds.size;
        const actions = new Setting(footerEl).addButton((button) => {
          button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:refresh");
          button.setButtonText(t("refresh")).setDisabled(this.loading).onClick(() => {
            this.pendingFocusKey = "deleted:refresh";
            void this.loadDeletedFiles();
          });
        });
        actions.settingEl.addClass("synch-deleted-files-actions");
        actions
          .addButton((button) => {
            button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:restore");
            button
              .setButtonText(
                selectedCount > 0
                  ? t("deleted.restoreSelectedCount", { count: selectedCount })
                  : t("deleted.restoreSelected"),
              )
              .setCta()
              .setDisabled(this.loading || selectedCount === 0)
              .onClick(() => {
                void this.restoreSelected();
              });
          })
          .addButton((button) => {
            button.buttonEl.setAttribute(FOCUS_KEY_ATTR, "deleted:purge");
            button
              .setButtonText(
                selectedCount > 0
                  ? t("deleted.purgeSelectedCount", { count: selectedCount })
                  : t("deleted.purgeSelected"),
              )
              .setDestructive()
              .setDisabled(this.loading || selectedCount === 0)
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

  private async restoreSelected(): Promise<void> {
    const selectedFiles = this.deletedFiles.filter((file) =>
      this.selectedEntryIds.has(file.entryId),
    );
    if (selectedFiles.length === 0) {
      return;
    }

    this.loading = true;
    this.render();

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
    this.render();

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
    this.render();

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
      this.render();
    }
  }
}
