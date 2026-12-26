import { getConflictOriginalPath } from "@synch/sync-runtime/rules";
import { ItemView, Notice, TFile, type WorkspaceLeaf } from "obsidian";

import { t } from "../../i18n";
import { formatBytes } from "../settings/format";
import type { SynchConflictFile } from "../contracts";
import { createNativeButton } from "../native-button";
import type { ConflictAction } from "./conflict-files";
import { openConfirmModal } from "../modals/confirm-modal";
import { LiveRegionAnnouncer } from "../live-region";
import { FOCUS_KEY_ATTR, withPreservedFocus } from "../focus";
import { ConflictPreviewModal } from "./conflict-preview-modal";
import {
  snapshotForBulk,
  type BulkConflictSnapshot,
  type ConflictPreview,
  type ConflictSnapshot,
} from "./conflict-preview";

export const SYNCH_CONFLICT_VIEW_TYPE = "synch-conflict-view";

export interface ConflictViewController {
  listConflicts(): Promise<SynchConflictFile[]>;
  previewConflict(
    copyPath: string,
  ): Promise<ConflictPreview>;
  resolveConflict(
    copyPath: string,
    action: ConflictAction,
    preview: ConflictSnapshot,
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
  private readonly selectedPaths = new Set<string>();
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
      this.pruneSelection();
    } catch (error) {
      if (requestId !== this.requestId) return;

      this.conflicts = [];
      this.selectedPaths.clear();
      this.loadError = error instanceof Error ? error.message : String(error);
    } finally {
      if (requestId === this.requestId) {
        this.loading = false;
        this.render();
      }
    }
  }

  private pruneSelection(): void {
    const valid = new Set(this.conflicts.map((conflict) => conflict.copyPath));
    for (const path of this.selectedPaths) {
      if (!valid.has(path)) {
        this.selectedPaths.delete(path);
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

        if (this.loadError) {
          root.createEl("p", { text: this.loadError, cls: "synch-conflict-error" });
          this.announcer?.assertive(this.loadError);
          return;
        }

        if (this.loading && this.conflicts.length === 0) {
          const loadingText = t("conflict.loading");
          root.createEl("p", { text: loadingText, cls: "synch-conflict-muted" });
          this.announcer?.polite(loadingText);
          return;
        }

        if (this.conflicts.length === 0) {
          const emptyText = t("conflict.empty");
          root.createEl("p", { text: emptyText, cls: "synch-conflict-muted" });
          this.announcer?.polite(emptyText);
          return;
        }

        this.renderSelectAll(root);

        const list = root.createDiv({ cls: "synch-conflict-list" });
        for (const conflict of this.conflicts) {
          this.renderRow(list, conflict);
        }
        if (this.selectedPaths.size > 0) {
          this.renderBulkBar(root);
        }
        if (!this.loading) {
          this.announcer?.polite(t("conflict.count", { count: this.conflicts.length }));
        }
      },
      {
        rowSelector: ".synch-conflict-row",
        scrollSelector: ".synch-conflict-list",
        fallbackSelector: `[${FOCUS_KEY_ATTR}="conflict:refresh"]`,
      },
    );
    if (!this.loading && this.restoreRefreshFocus && this.refreshButton) {
      this.restoreRefreshFocus = false;
      this.refreshButton.focus();
    }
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
    refresh.toggleClass("is-disabled", this.loading);
    refresh.setAttribute(FOCUS_KEY_ATTR, "conflict:refresh");
    this.refreshButton = refresh;
  }

  private renderSelectAll(root: HTMLElement): void {
    const row = root.createEl("label", { cls: "synch-conflict-select-all" });
    const checkbox = row.createEl("input", {
      cls: "synch-conflict-checkbox",
      attr: { type: "checkbox" },
    });
    const selectedCount = this.selectedPaths.size;
    checkbox.checked = this.conflicts.length > 0 && selectedCount === this.conflicts.length;
    checkbox.indeterminate = selectedCount > 0 && selectedCount < this.conflicts.length;
    checkbox.disabled = this.loading || this.resolving;
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        for (const conflict of this.conflicts) {
          this.selectedPaths.add(conflict.copyPath);
        }
      } else {
        this.selectedPaths.clear();
      }
      this.render();
    });
    row.createSpan({ text: t("conflict.selectAll") });
  }

  /**
   * One copy per row, named by the file the user knows (the original) rather
   * than the long `.sync-conflict-*` name; the copy's own path stays available
   * in the tooltip. Only actions that cannot lose content are offered here.
   */
  private renderRow(container: HTMLElement, conflict: SynchConflictFile): void {
    const selected = this.selectedPaths.has(conflict.copyPath);
    const row = container.createDiv({ cls: "synch-conflict-row" });
    if (!conflict.originalExists) row.addClass("is-missing-original");
    if (selected) row.addClass("is-selected");

    const fileName = basename(conflict.originalPath);
    const checkbox = row.createEl("input", {
      cls: "synch-conflict-checkbox synch-conflict-row-checkbox",
      attr: {
        type: "checkbox",
        "aria-label": t("conflict.selectFile", { name: fileName }),
      },
    });
    checkbox.setAttribute(FOCUS_KEY_ATTR, `conflict:select:${conflict.copyPath}`);
    checkbox.checked = selected;
    checkbox.disabled = this.loading || this.resolving;
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        this.selectedPaths.add(conflict.copyPath);
      } else {
        this.selectedPaths.delete(conflict.copyPath);
      }
      this.render();
    });

    const body = row.createDiv({ cls: "synch-conflict-row-body" });
    const top = body.createDiv({ cls: "synch-conflict-row-top" });
    const name = createNativeButton(top, {
      ariaLabel: conflict.originalPath,
      text: fileName,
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
        this.selectedPaths.delete(conflict.copyPath);
        this.controller.hideConflict(conflict.copyPath);
        void this.refresh();
      },
    });
    dismiss.setAttribute(FOCUS_KEY_ATTR, `conflict:dismiss:${conflict.copyPath}`);

    const location = [parentPath(conflict.originalPath), formatConflictTime(conflict.modifiedAt)]
      .filter((part): part is string => Boolean(part));
    body.createDiv({ text: location.join(" · "), cls: "synch-conflict-row-meta" });
    if (conflict.originalSize !== null) {
      body.createDiv({
        text: t("conflict.sizeDifference", {
          copySize: formatBytes(conflict.copySize),
          originalSize: formatBytes(conflict.originalSize),
        }),
        cls: "synch-conflict-row-meta",
      });
    }

    if (!conflict.originalExists) {
      body.createDiv({
        text: t("conflict.originalMissing"),
        cls: "synch-conflict-row-warning",
      });
    }

    const isPreviewing = this.previewingCopyPath === conflict.copyPath;
    const actions = body.createDiv({ cls: "synch-conflict-row-actions" });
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

  private renderBulkBar(root: HTMLElement): void {
    const count = this.selectedPaths.size;
    const footer = root.createDiv({ cls: "synch-conflict-bulk-bar" });
    footer.createDiv({
      cls: "synch-conflict-bulk-count",
      text: t("conflict.selectedCount", { count }),
    });
    const actions = footer.createDiv({ cls: "synch-conflict-bulk-actions" });
    this.addButton(
      actions,
      t("conflict.keepOriginalCount", { count }),
      () => this.applyBulkAction("keep-original"),
    );
    this.addButton(
      actions,
      t("conflict.keepCopyCount", { count }),
      () => this.applyBulkAction("keep-copy"),
    );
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

  /** Asks for confirmation for whole-file actions, or applies a custom hunk merge in one step. */
  private async applyAction(
    conflict: SynchConflictFile,
    action: ConflictAction,
    preview: ConflictPreview,
  ): Promise<void> {
    const isCustomMerge = typeof action === "object" && action.type === "merge-custom";
    const path = conflict.originalPath;
    const done = action === "keep-original"
      ? t("conflict.resolvedKeepOriginal")
      : action === "keep-copy"
        ? t("conflict.resolvedKeepCopy")
        : t("conflict.resolvedMerge");

    if (!isCustomMerge) {
      const question = action === "keep-original"
        ? t("conflict.resolveKeepOriginal", { path })
        : action === "keep-copy"
          ? t("conflict.resolveKeepCopy", { path })
          : t("conflict.resolveMerge", { path });
      if (!(await openConfirmModal(this.app, question, t("conflict.resolve")))) return;
    }

    this.resolving = true;
    this.render();
    try {
      await this.controller.resolveConflict(conflict.copyPath, action, preview);
      this.selectedPaths.delete(conflict.copyPath);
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

  private async applyBulkAction(action: "keep-original" | "keep-copy"): Promise<void> {
    const selected = this.conflicts.filter((conflict) => this.selectedPaths.has(conflict.copyPath));
    if (selected.length === 0) return;

    if (action === "keep-copy" && new Set(selected.map((item) => item.originalPath)).size < selected.length) {
      new Notice(t("conflict.selectOneCopyPerOriginal"));
      return;
    }

    this.resolving = true;
    this.render();
    const prepared: Array<{ conflict: SynchConflictFile; snapshot: BulkConflictSnapshot }> = [];
    const failures: Array<{ path: string; message: string }> = [];
    const recordFailure = (conflict: SynchConflictFile, error: unknown) => {
      failures.push({
        path: conflict.originalPath,
        message: error instanceof Error ? error.message : String(error),
      });
    };
    let resolved = 0;
    try {
      // Freeze the entire batch before confirmation, including absent originals.
      for (const conflict of selected) {
        if (this.closed) return;
        try {
          const preview = await this.controller.previewConflict(conflict.copyPath);
          prepared.push({ conflict, snapshot: await snapshotForBulk(preview) });
        } catch (error) {
          recordFailure(conflict, error);
        }
      }

      if (this.closed) return;
      const count = prepared.length;
      if (count > 0) {
        const question = action === "keep-original"
          ? t("conflict.bulkConfirmKeepOriginal", { count })
          : t("conflict.bulkConfirmKeepCopy", { count });
        const confirmLabel = action === "keep-original"
          ? t("conflict.keepOriginalCount", { count })
          : t("conflict.keepCopyCount", { count });
        if (!(await openConfirmModal(this.app, question, confirmLabel)) || this.closed) return;
      }

      for (const { conflict, snapshot } of prepared) {
        try {
          await this.controller.resolveConflict(conflict.copyPath, action, snapshot);
          this.selectedPaths.delete(conflict.copyPath);
          resolved += 1;
        } catch (error) {
          recordFailure(conflict, error);
        }
      }

      if (failures.length === 0) {
        new Notice(t("conflict.bulkResolved", { count: resolved }));
      } else {
        const details = failures
          .slice(0, 5)
          .map((failure) => `${failure.path} (${failure.message})`)
          .join("; ");
        const suffix = failures.length > 5 ? ` (+${failures.length - 5} more)` : "";
        new Notice(
          t("conflict.bulkSummary", {
            resolved,
            skipped: failures.length,
            details: `${details}${suffix}`,
          }),
        );
      }

      await this.refresh();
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
