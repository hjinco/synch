import { isImagePath } from "@synch/sync-runtime/rules";
import { Modal, setIcon, Setting, type App } from "obsidian";
import { toArrayBuffer } from "@synch/vault-crypto";

import {
  assembleMergedText,
  buildDiffHunks,
  renderLineDiff,
  type DiffHunkSegment,
  type DiffSegment,
  type HunkChoice,
} from "../render-line-diff";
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
 * Comparison of a conflict copy against its original, and the place where
 * whole-file choices or interactive per-hunk merges are offered.
 *
 * "Keep original" and "Keep copy" each discard one side, so they are kept off
 * the list and placed under the comparison: the user picks a side while looking
 * at what that side contains, not from a file name alone.
 */
export class ConflictPreviewModal extends Modal {
  private readonly imageUrls: string[] = [];
  private readonly hunkChoices = new Map<number, HunkChoice>();
  private segments: DiffSegment[] = [];
  private hunks: DiffHunkSegment[] = [];
  private previewMerged = false;
  private progressEl: HTMLElement | null = null;
  private previewToggleBtn: HTMLButtonElement | null = null;
  private diffBodyEl: HTMLElement | null = null;
  private applyMergedBtn: HTMLButtonElement | null = null;

  constructor(
    app: App,
    private readonly options: ConflictPreviewModalOptions,
  ) {
    super(app);
  }

  onOpen(): void {
    const { conflict, preview } = this.options;
    const { contentEl } = this;
    contentEl.empty();
    this.hunkChoices.clear();
    this.previewMerged = false;
    this.segments = [];
    this.hunks = [];
    this.progressEl = null;
    this.previewToggleBtn = null;
    this.diffBodyEl = null;
    this.applyMergedBtn = null;

    this.modalEl?.addClass("synch-conflict-preview-modal");

    new Setting(contentEl).setName(t("conflict.previewHeader")).setHeading();
    contentEl.createDiv({
      cls: "synch-preview-path",
      text: t("conflict.originalPath", { path: conflict.originalPath }),
    });
    contentEl.createDiv({
      cls: "synch-preview-meta",
      text: t("conflict.copyPath", { path: conflict.copyPath }),
    });

    let interactiveMerge = false;
    if (preview.originalFile && isImagePath(conflict.originalPath)) {
      this.renderImages(contentEl);
    } else if (preview.original !== null && preview.copy !== null) {
      if (preview.merged === null) {
        this.segments = buildDiffHunks(preview.original, preview.copy);
        this.hunks = this.segments.filter(
          (segment): segment is DiffHunkSegment => segment.type === "hunk",
        );
      }

      if (preview.merged === null && this.hunks.length > 0) {
        interactiveMerge = true;
        this.renderInteractiveMerge(contentEl);
      } else {
        const hint =
          preview.merged === null ? t("conflict.mergeUnavailable") : t("conflict.mergeAvailable");
        contentEl.createDiv({ cls: "synch-conflict-modal-hint", text: hint });
        renderLineDiff(contentEl, preview.original, preview.copy, {
          removed: t("conflict.diffLegendOriginal"),
          added: t("conflict.diffLegendCopy"),
          noChanges: t("conflict.diffNoChanges"),
        });
      }
    } else if (!preview.originalFile) {
      contentEl.createDiv({
        cls: "synch-conflict-modal-hint synch-conflict-modal-warning",
        text: t("conflict.originalMissing"),
      });
      this.renderCopyOnly(contentEl);
    } else {
      contentEl.createDiv({ cls: "synch-conflict-modal-hint", text: t("conflict.binaryNotice") });
    }

    this.renderActions(contentEl, interactiveMerge);
  }

  onClose(): void {
    for (const url of this.imageUrls) URL.revokeObjectURL(url);
    this.imageUrls.length = 0;
    this.hunkChoices.clear();
    this.segments = [];
    this.hunks = [];
    this.progressEl = null;
    this.previewToggleBtn = null;
    this.diffBodyEl = null;
    this.applyMergedBtn = null;
    this.contentEl.empty();
  }

  private renderInteractiveMerge(contentEl: HTMLElement): void {
    const diffContainer = contentEl.createDiv({
      cls: "synch-preview-content synch-preview-diff synch-conflict-interactive-diff",
    });

    const toolbar = diffContainer.createDiv({ cls: "synch-conflict-merge-toolbar" });
    const legend = toolbar.createDiv({ cls: "synch-conflict-merge-legend" });
    legend.createSpan({
      cls: "synch-preview-diff-legend-removed",
      text: t("conflict.diffLegendOriginal"),
    });
    legend.createSpan({
      cls: "synch-preview-diff-legend-added",
      text: t("conflict.diffLegendCopy"),
    });

    const controls = toolbar.createDiv({ cls: "synch-conflict-merge-controls" });
    this.progressEl = controls.createSpan({
      cls: "synch-conflict-hunk-progress",
      text: t("conflict.hunksChosen", { chosen: 0, total: this.hunks.length }),
    });

    const toggleBtn = controls.createEl("button", {
      cls: "synch-conflict-preview-toggle",
      attr: { type: "button", "aria-pressed": "false" },
    });
    const toggleIcon = toggleBtn.createSpan({ cls: "synch-conflict-preview-toggle-icon" });
    toggleIcon.setAttribute("aria-hidden", "true");
    setIcon(toggleIcon, "eye");
    toggleBtn.createSpan({ text: t("conflict.previewMerged") });
    toggleBtn.addEventListener("click", () => {
      this.previewMerged = !this.previewMerged;
      this.updatePreviewToggleState();
      this.renderInteractiveDiffBody();
    });
    this.previewToggleBtn = toggleBtn;

    this.diffBodyEl = diffContainer.createDiv({ cls: "synch-conflict-diff-scroll" });
    this.renderInteractiveDiffBody();
  }

  private renderInteractiveDiffBody(): void {
    const container = this.diffBodyEl;
    if (!container) return;
    container.empty();

    if (this.previewMerged) {
      const mergedText = assembleMergedText(this.segments, this.hunkChoices);
      container.createEl("pre", {
        cls: "synch-preview-raw synch-conflict-merged-preview",
        text: mergedText,
      });
      return;
    }

    for (const segment of this.segments) {
      if (segment.type === "context") {
        this.renderContextSegment(container, segment.lines, segment.startLine);
      } else {
        this.renderHunkCard(container, segment);
      }
    }
  }

  private renderContextSegment(
    container: HTMLElement,
    lines: readonly string[],
    startLine: number,
  ): void {
    const block = container.createDiv({ cls: "synch-conflict-context-block" });
    for (let i = 0; i < lines.length; i += 1) {
      const row = block.createDiv({ cls: "synch-conflict-context-row" });
      row.createSpan({
        cls: "synch-conflict-line-num",
        text: String(startLine + i),
      });
      row.createEl("code", {
        cls: "synch-preview-diff-line",
        text: lines[i] === "" ? " " : lines[i],
      });
    }
  }

  private renderHunkCard(container: HTMLElement, hunk: DiffHunkSegment): void {
    const card = container.createDiv({ cls: "synch-conflict-hunk" });
    card.setAttribute("data-hunk-index", String(hunk.index));

    const header = card.createDiv({ cls: "synch-conflict-hunk-header" });
    header.createSpan({
      cls: "synch-conflict-hunk-label",
      text: t("conflict.hunkLabel", {
        index: hunk.index + 1,
        startLine: hunk.startLine,
        endLine: hunk.endLine,
      }),
    });

    const group = header.createDiv({ cls: "synch-conflict-hunk-choices" });
    group.setAttribute("role", "group");

    const options: Array<{ choice: HunkChoice; label: string }> = [
      { choice: "original", label: t("conflict.keepOriginal") },
      { choice: "copy", label: t("conflict.keepCopy") },
      { choice: "both", label: t("conflict.keepBoth") },
    ];
    const buttons: Array<{ choice: HunkChoice; button: HTMLButtonElement }> = [];
    const currentChoice = this.hunkChoices.get(hunk.index);

    for (const option of options) {
      const button = group.createEl("button", {
        text: option.label,
        cls: "synch-conflict-hunk-choice",
        attr: { type: "button", "data-choice": option.choice },
      });
      const selected = currentChoice === option.choice;
      if (selected) button.addClass("is-selected");
      button.setAttribute("aria-pressed", String(selected));
      button.addEventListener("click", () => {
        this.hunkChoices.set(hunk.index, option.choice);
        for (const item of buttons) {
          const isSelected = item.choice === option.choice;
          if (isSelected) item.button.addClass("is-selected");
          else item.button.removeClass("is-selected");
          item.button.setAttribute("aria-pressed", String(isSelected));
        }
        this.updateHunkProgress();
      });
      buttons.push({ choice: option.choice, button });
    }

    const linesEl = card.createDiv({ cls: "synch-conflict-hunk-lines" });
    for (const line of hunk.originalLines) {
      const row = linesEl.createDiv({ cls: "synch-preview-diff-row synch-preview-diff-removed" });
      row.createSpan({ cls: "synch-preview-diff-marker", text: "-" });
      row.createEl("code", {
        cls: "synch-preview-diff-line",
        text: line === "" ? " " : line,
      });
    }
    for (const line of hunk.copyLines) {
      const row = linesEl.createDiv({ cls: "synch-preview-diff-row synch-preview-diff-added" });
      row.createSpan({ cls: "synch-preview-diff-marker", text: "+" });
      row.createEl("code", {
        cls: "synch-preview-diff-line",
        text: line === "" ? " " : line,
      });
    }
  }

  private updatePreviewToggleState(): void {
    if (!this.previewToggleBtn) return;
    if (this.previewMerged) {
      this.previewToggleBtn.addClass("is-active");
    } else {
      this.previewToggleBtn.removeClass("is-active");
    }
    this.previewToggleBtn.setAttribute("aria-pressed", String(this.previewMerged));
  }

  private updateHunkProgress(): void {
    const chosen = this.hunkChoices.size;
    const total = this.hunks.length;
    this.progressEl?.setText(t("conflict.hunksChosen", { chosen, total }));
    if (this.applyMergedBtn) {
      this.applyMergedBtn.disabled = chosen < total;
    }
  }

  private renderActions(contentEl: HTMLElement, interactiveMerge: boolean): void {
    const { preview } = this.options;
    const buttons = contentEl.createDiv({
      cls: interactiveMerge
        ? "modal-button-container synch-conflict-modal-footer"
        : "modal-button-container",
    });

    if (interactiveMerge) {
      const wholeFile = buttons.createDiv({ cls: "synch-conflict-modal-footer-secondary" });
      if (preview.originalFile) {
        this.addChoice(wholeFile, t("conflict.keepOriginal"), "keep-original");
      }
      this.addChoice(wholeFile, t("conflict.keepCopy"), "keep-copy");

      const applyBtn = buttons.createEl("button", {
        text: t("conflict.applyMerged"),
        cls: "mod-cta synch-conflict-apply-merged",
        attr: { type: "button" },
      });
      applyBtn.disabled = this.hunkChoices.size < this.hunks.length;
      applyBtn.addEventListener("click", () => {
        if (this.hunkChoices.size < this.hunks.length) return;
        const mergedText = assembleMergedText(this.segments, this.hunkChoices);
        this.close();
        this.options.onChoose({ type: "merge-custom", mergedText });
      });
      this.applyMergedBtn = applyBtn;
      return;
    }

    // "Keep original" is meaningless when there is no original to keep.
    if (preview.originalFile) {
      this.addChoice(buttons, t("conflict.keepOriginal"), "keep-original");
    }
    this.addChoice(buttons, t("conflict.keepCopy"), "keep-copy");
    if (preview.originalFile && preview.merged !== null) {
      this.addChoice(buttons, t("conflict.merge"), "merge", true);
    }
  }

  private addChoice(
    container: HTMLElement,
    label: string,
    action: ConflictAction,
    primary = false,
  ): void {
    const button = container.createEl("button", {
      text: label,
      cls: primary ? "mod-cta" : undefined,
    });
    button.addEventListener("click", () => {
      this.close();
      this.options.onChoose(action);
    });
  }

  /** Images use the same captured bytes as resolution, never a live vault URL. */
  private renderImages(contentEl: HTMLElement): void {
    const { preview } = this.options;
    const grid = contentEl.createDiv({ cls: "synch-conflict-image-compare" });
    if (preview.originalFile) {
      this.renderImage(
        grid,
        preview.originalFile,
        t("conflict.diffLegendOriginal"),
        "synch-preview-diff-legend-removed",
      );
    }
    this.renderImage(
      grid,
      preview.copyFile,
      t("conflict.diffLegendCopy"),
      "synch-preview-diff-legend-added",
    );
  }

  private renderImage(
    container: HTMLElement,
    snapshot: ConflictFileSnapshot,
    label: string,
    legendClass: string,
  ): void {
    const figure = container.createDiv({ cls: "synch-conflict-image-side" });
    figure.createSpan({ cls: legendClass, text: label });
    const frame = figure.createDiv({ cls: "synch-preview-content synch-preview-image" });
    const extension = snapshot.path.split(".").pop()?.toLowerCase() ?? "";
    const mimeType =
      extension === "svg"
        ? "image/svg+xml"
        : extension === "jpg"
          ? "image/jpeg"
          : extension === "ico"
            ? "image/x-icon"
            : `image/${extension}`;
    const url = URL.createObjectURL(new Blob([toArrayBuffer(snapshot.bytes)], { type: mimeType }));
    this.imageUrls.push(url);
    frame.createEl("img", { attr: { alt: snapshot.path, src: url } });
  }

  private renderCopyOnly(contentEl: HTMLElement): void {
    const { preview } = this.options;
    if (isImagePath(preview.copyFile.path)) {
      this.renderImage(
        contentEl,
        preview.copyFile,
        t("conflict.diffLegendCopy"),
        "synch-preview-diff-legend-added",
      );
    } else if (preview.copy !== null) {
      contentEl.createEl("pre", {
        cls: "synch-preview-content synch-preview-raw",
        text: preview.copy,
      });
    } else {
      contentEl.createDiv({ cls: "synch-conflict-modal-hint", text: t("conflict.binaryNotice") });
    }
  }
}
