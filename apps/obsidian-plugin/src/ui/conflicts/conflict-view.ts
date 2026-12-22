import { getConflictOriginalPath } from "@synch/sync-runtime/rules";
import { ItemView, Notice, TFile, type WorkspaceLeaf } from "obsidian";

import { t } from "../../i18n";
import { formatBytes } from "../settings/format";
import type { SynchConflictFile } from "../contracts";
import { createNativeButton } from "../native-button";
import type { ConflictAction } from "./conflict-files";
import { openConfirmModal } from "../modals/confirm-modal";
import { FOCUS_KEY_ATTR, withPreservedFocus } from "../focus";
import { LiveRegionAnnouncer } from "../live-region";
import { ConflictPreviewModal } from "./conflict-preview-modal";
import type { ConflictPreview } from "./conflict-preview";

export const SYNCH_CONFLICT_VIEW_TYPE = "synch-conflict-view";

export interface ConflictViewController {
  listConflicts(): Promise<SynchConflictFile[]>;
  previewConflict(
    copyPath: string,
  ): Promise<ConflictPreview>;
  resolveConflict(
    copyPath: string,
    action: ConflictAction,
    preview: ConflictPreview,
  ): Promise<void>;
  hideConflict(copyPath: string): void;
}

/**
 * Lists conflict copies left in the vault and lets the user settle each one.
 *
 * Every action ends in an ordinary vault write or delete, so the plugin's normal
 * file watching picks the change up and syncs it. Nothing here talks to the sync
 * engine directly.
 */
export class SynchConflictView extends ItemView {
  private requestId = 0;
  private loading = false;
  private conflicts: SynchConflictFile[] = [];
  private refreshTimer: number | null = null;
  private closed = false;
  private resolving = false;
  private previewingCopyPath: string | null = null;
  private loadError: string | null = null;
  private refreshButton: HTMLButtonElement | null = null;
  private restoreRefreshFocus = false;
  private announcer: LiveRegionAnnouncer | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly controller: ConflictViewController,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return SYNCH_CONFLICT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return t("conflict.viewName");
  }

  getIcon(): string {
    return "git-merge";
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
    this.cancelQueuedRefresh();
    this.announcer?.destroy();
    this.announcer = null;
    return Promise.resolve();
  }

  queueRefresh(paths?: readonly string[]): void {
    // Folder events omit paths because they can move whole conflict subtrees.
    if (paths && !paths.some((path) =>
      getConflictOriginalPath(path) !== null || this.conflicts.some((conflict) =>
        path === conflict.originalPath || path === conflict.copyPath,
      ),
    )) return;
    if (this.closed || this.refreshTimer !== null) return;
    this.requestId++;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 100);
  }

  private cancelQueuedRefresh(): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    this.cancelQueuedRefresh();
    const requestId = ++this.requestId;
    this.loading = true;
    this.render();

    try {
      const conflicts = await this.controller.listConflicts();
      if (requestId !== this.requestId) return;

      // Listing only reads metadata. Contents are loaded on demand when the
      // user opens a comparison, including whether automatic merge is possible.
      this.loadError = null;
      this.conflicts = conflicts;
    } catch (error) {
      if (requestId !== this.requestId) return;

      this.conflicts = [];
      this.loadError = error instanceof Error ? error.message : String(error);
    } finally {
      if (requestId === this.requestId) {
        this.loading = false;
        this.render();
      }
    }
  }

  private render(): void {
    const root = this.contentEl;
    withPreservedFocus(
      root,
      () => {
        root.empty();
        root.addClass("synch-conflict-view");

        this.renderHeader(root);

        if (!this.loading && this.restoreRefreshFocus && this.refreshButton) {
          this.restoreRefreshFocus = false;
          this.refreshButton.focus();
        }

        if (this.loadError) {
          root.createEl("p", { text: this.loadError, cls: "synch-conflict-error" });
          this.announcer?.assertive(this.loadError);
          return;
        }

        if (this.loading && this.conflicts.length === 0) {
          root.createEl("p", { text: t("conflict.loading"), cls: "synch-conflict-muted" });
          this.announcer?.polite(t("conflict.loading"));
          return;
        }

        if (this.conflicts.length === 0) {
          root.createEl("p", { text: t("conflict.empty"), cls: "synch-conflict-muted" });
          this.announcer?.polite(t("conflict.empty"));
          return;
        }

        const list = root.createDiv({ cls: "synch-conflict-list" });
        for (const conflict of this.conflicts) {
          this.renderRow(list, conflict);
        }
        if (!this.loading) {
          this.announcer?.polite(t("conflict.count", { count: this.conflicts.length }));
        }
      },
      {
        rowSelector: ".synch-conflict-row",
        fallbackSelector: `[${FOCUS_KEY_ATTR}="conflict:refresh"]`,
      },
    );
  }

  /** Title, count, and refresh share one line so the list starts high in a narrow sidebar. */
  private renderHeader(root: HTMLElement): void {
    const header = root.createDiv({ cls: "synch-conflict-header" });
    const title = header.createDiv({ cls: "synch-conflict-title" });
    title.createSpan({ text: t("conflict.header") });
    if (!this.loadError && this.conflicts.length > 0) {
      title.createSpan({
        text: String(this.conflicts.length),
        cls: "synch-conflict-count",
        attr: { "aria-label": t("conflict.count", { count: this.conflicts.length }) },
      });
    }

    const refresh = createNativeButton(header, {
      ariaLabel: t("refresh"),
      cls: "clickable-icon synch-conflict-refresh",
      icon: "refresh-cw",
      disabled: this.loading,
      tooltip: t("refresh"),
      onClick: () => {
        if (this.loading) return;
        this.restoreRefreshFocus = refresh.ownerDocument?.activeElement === refresh;
        void this.refresh();
      },
    });
    refresh.setAttribute(FOCUS_KEY_ATTR, "conflict:refresh");
    this.refreshButton = refresh;
  }

  /**
   * One copy per row, named by the file the user knows (the original) rather
   * than the long `.sync-conflict-*` name; the copy's own path stays available
   * in the tooltip. Only actions that cannot lose content are offered here.
   */
  private renderRow(container: HTMLElement, conflict: SynchConflictFile): void {
    const row = container.createDiv({ cls: "synch-conflict-row" });
    if (!conflict.originalExists) row.addClass("is-missing-original");

    const top = row.createDiv({ cls: "synch-conflict-row-top" });
    const name = createNativeButton(top, {
      ariaLabel: conflict.originalPath,
      text: basename(conflict.originalPath),
      cls: "synch-conflict-row-name",
      tooltip: `${t("conflict.originalPath", { path: conflict.originalPath })}\n${t("conflict.copyPath", { path: conflict.copyPath })}`,
      onClick: () => {
        void this.openFile(conflict.originalExists ? conflict.originalPath : conflict.copyPath);
      },
    });

    name.setAttribute(FOCUS_KEY_ATTR, `conflict:open:${conflict.copyPath}`);
    const dismiss = createNativeButton(top, {
      ariaLabel: t("conflict.dismiss"),
      cls: "clickable-icon synch-conflict-dismiss",
      icon: "x",
      tooltip: t("conflict.dismissHint"),
      onClick: () => {
        this.controller.hideConflict(conflict.copyPath);
        void this.refresh();
      },
    });

    dismiss.setAttribute(FOCUS_KEY_ATTR, `conflict:dismiss:${conflict.copyPath}`);
    const location = [parentPath(conflict.originalPath), formatConflictTime(conflict.modifiedAt)]
      .filter((part): part is string => Boolean(part));
    row.createDiv({ text: location.join(" · "), cls: "synch-conflict-row-meta" });
    if (conflict.originalSize !== null) {
      row.createDiv({
        text: t("conflict.sizeDifference", {
          copySize: formatBytes(conflict.copySize),
          originalSize: formatBytes(conflict.originalSize),
        }),
        cls: "synch-conflict-row-meta",
      });
    }

    if (!conflict.originalExists) {
      row.createDiv({
        text: t("conflict.originalMissing"),
        cls: "synch-conflict-row-warning",
      });
    }

    const isPreviewing = this.previewingCopyPath === conflict.copyPath;
    const actions = row.createDiv({ cls: "synch-conflict-row-actions" });
    const resolveButton = this.addButton(
      actions,
      isPreviewing ? t("preview.loading") : `${t("conflict.resolve")}…`,
      () => this.openPreview(conflict),
    );
    if (isPreviewing) {
      resolveButton.disabled = true;
    }
    resolveButton.setAttribute(FOCUS_KEY_ATTR, `conflict:resolve:${conflict.copyPath}`);
  }

  private addButton(
    container: HTMLElement,
    label: string,
    onClick: () => void | Promise<void>,
    primary = false,
  ): HTMLButtonElement {
    return createNativeButton(container, {
      ariaLabel: label,
      text: label,
      cls: primary ? "synch-conflict-action mod-cta" : "synch-conflict-action",
      disabled: this.loading || this.resolving,
      onClick: () => {
        void onClick();
      },
    });
  }

  private async openFile(path: string): Promise<void> {
    // Open by path, not link text: link resolution would treat an extensionless
    // name as a note and could create a new file instead of opening this one.
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
  }

  /** Asks for confirmation, then applies one resolution to the vault. */
  private async applyAction(
    conflict: SynchConflictFile,
    action: ConflictAction,
    preview: ConflictPreview,
  ): Promise<void> {
    const path = conflict.originalPath;
    const [question, done] = action === "keep-original"
      ? [t("conflict.resolveKeepOriginal", { path }), t("conflict.resolvedKeepOriginal")]
      : action === "keep-copy"
        ? [t("conflict.resolveKeepCopy", { path }), t("conflict.resolvedKeepCopy")]
        : [t("conflict.resolveMerge", { path }), t("conflict.resolvedMerge")];
    if (!(await openConfirmModal(this.app, question, t("conflict.resolve")))) return;

    this.resolving = true;
    this.render();
    try {
      await this.controller.resolveConflict(conflict.copyPath, action, preview);
      new Notice(done);
      await this.refresh();
    } catch (error) {
      new Notice(
        t("conflict.resolveFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      this.resolving = false;
      if (!this.closed) this.render();
    }
  }

  private async openPreview(conflict: SynchConflictFile): Promise<void> {
    if (this.previewingCopyPath !== null || this.resolving) {
      return;
    }

    this.previewingCopyPath = conflict.copyPath;
    this.render();
    try {
      const preview = await this.controller.previewConflict(conflict.copyPath);
      if (this.closed) {
        return;
      }
      new ConflictPreviewModal(this.app, {
        conflict,
        preview,
        onChoose: (action) => {
          void this.applyAction(conflict, action, preview);
        },
      }).open();
    } catch (error) {
      if (!this.closed) {
        new Notice(
          t("conflict.resolveFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      if (this.previewingCopyPath === conflict.copyPath) {
        this.previewingCopyPath = null;
      }
      if (!this.closed) {
        this.render();
      }
    }
  }
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Folder of a vault path, or null for files at the vault root. */
function parentPath(path: string): string | null {
  const slashIndex = path.lastIndexOf("/");
  return slashIndex > 0 ? path.slice(0, slashIndex) : null;
}

function formatConflictTime(value: number): string {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
