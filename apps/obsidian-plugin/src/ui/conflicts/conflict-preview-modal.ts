import { isImagePath } from "@synch/sync-runtime/rules";
import { ConfirmationModal, type App } from "obsidian";
import { toArrayBuffer } from "@synch/vault-crypto";

import { renderLineDiff } from "../render-line-diff";
import { t } from "../../i18n";
import type { SynchConflictFile } from "../contracts";
import type { ConflictAction } from "./conflict-files";
import type { ConflictPreview, ConflictFileSnapshot } from "./conflict-preview";

export interface ConflictPreviewModalOptions {
  conflict: SynchConflictFile;
  preview: ConflictPreview;
  /** Called after the modal closes with the side the user chose. */
  onChoose: (action: ConflictAction) => void;
}

/**
 * Comparison of a conflict copy against its original, and the only place the
 * whole-file choices are offered.
 *
 * "Keep original" and "Keep copy" each discard one side, so they are kept off
 * the list and placed under the comparison: the user picks a side while looking
 * at what that side contains, not from a file name alone.
 */
export class ConflictPreviewModal extends ConfirmationModal {
  private readonly imageUrls: string[] = [];
  constructor(
    app: App,
    private readonly options: ConflictPreviewModalOptions,
  ) {
    super(app);
  }

  onOpen(): void {
    const { conflict, preview } = this.options;
    const { contentEl } = this;
    this.setTitle(t("conflict.previewHeader"));
    contentEl.createDiv({
      cls: "synch-preview-path",
      text: t("conflict.originalPath", { path: conflict.originalPath }),
    });
    contentEl.createDiv({
      cls: "synch-preview-meta",
      text: t("conflict.copyPath", { path: conflict.copyPath }),
    });

    if (preview.originalFile && isImagePath(conflict.originalPath)) {
      this.renderImages(contentEl);
    } else if (preview.original !== null && preview.copy !== null) {
      const hint = preview.merged === null
        ? t("conflict.mergeUnavailable")
        : t("conflict.mergeAvailable");
      contentEl.createDiv({ cls: "synch-conflict-modal-hint", text: hint });
      renderLineDiff(contentEl, preview.original, preview.copy, {
        removed: t("conflict.diffLegendOriginal"),
        added: t("conflict.diffLegendCopy"),
        noChanges: t("conflict.diffNoChanges"),
      });
    } else if (!preview.originalFile) {
      contentEl.createDiv({
        cls: "synch-conflict-modal-hint synch-conflict-modal-warning",
        text: t("conflict.originalMissing"),
      });
      this.renderCopyOnly(contentEl);
    } else {
      contentEl.createDiv({ cls: "synch-conflict-modal-hint", text: t("conflict.binaryNotice") });
    }

    this.renderActions();
  }

  onClose(): void {
    for (const url of this.imageUrls) URL.revokeObjectURL(url);
    this.imageUrls.length = 0;
    this.contentEl.empty();
  }

  private renderActions(): void {
    const { preview } = this.options;

    // "Keep original" is meaningless when there is no original to keep.
    if (preview.originalFile) {
      this.addChoice(t("conflict.keepOriginal"), "keep-original");
    }
    this.addChoice(t("conflict.keepCopy"), "keep-copy");
    if (preview.originalFile && preview.merged !== null) {
      this.addChoice(t("conflict.merge"), "merge", true);
    }
  }

  private addChoice(
    label: string,
    action: ConflictAction,
    primary = false,
  ): void {
    this.addButton((button) => {
      if (primary) button.setCta();
      button.setButtonText(label).onClick(() => {
        this.close();
        this.options.onChoose(action);
        return true;
      });
    });
  }

  /** Images use the same captured bytes as resolution, never a live vault URL. */
  private renderImages(contentEl: HTMLElement): void {
    const { preview } = this.options;
    const grid = contentEl.createDiv({ cls: "synch-conflict-image-compare" });
    if (preview.originalFile) {
      this.renderImage(grid, preview.originalFile, t("conflict.diffLegendOriginal"), "synch-preview-diff-legend-removed");
    }
    this.renderImage(grid, preview.copyFile, t("conflict.diffLegendCopy"), "synch-preview-diff-legend-added");
  }

  private renderImage(container: HTMLElement, snapshot: ConflictFileSnapshot, label: string, legendClass: string): void {
    const figure = container.createDiv({ cls: "synch-conflict-image-side" });
    figure.createSpan({ cls: legendClass, text: label });
    const frame = figure.createDiv({ cls: "synch-preview-content synch-preview-image" });
    const extension = snapshot.path.split(".").pop()?.toLowerCase() ?? "";
    const mimeType = extension === "svg" ? "image/svg+xml"
      : extension === "jpg" ? "image/jpeg"
        : extension === "ico" ? "image/x-icon" : `image/${extension}`;
    const url = URL.createObjectURL(new Blob([toArrayBuffer(snapshot.bytes)], { type: mimeType }));
    this.imageUrls.push(url);
    frame.createEl("img", { attr: { alt: snapshot.path, src: url } });
  }

  private renderCopyOnly(contentEl: HTMLElement): void {
    const { preview } = this.options;
    if (isImagePath(preview.copyFile.path)) {
      this.renderImage(contentEl, preview.copyFile, t("conflict.diffLegendCopy"), "synch-preview-diff-legend-added");
    } else if (preview.copy !== null) {
      contentEl.createEl("pre", { cls: "synch-preview-content synch-preview-raw", text: preview.copy });
    } else {
      contentEl.createDiv({ cls: "synch-conflict-modal-hint", text: t("conflict.binaryNotice") });
    }
  }
}
