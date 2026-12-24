import { Component, MarkdownRenderer, Modal, Notice, Setting, setIcon, type App } from "obsidian";

import { renderLineDiff } from "../render-line-diff";
import { t } from "../../i18n";
import type { SynchVersionPreview } from "../contracts";
import { formatBytes } from "../settings/format";

export interface VersionPreviewModalOptions {
  onRestore?: () => boolean | void | Promise<boolean | void>;
  restoreLabel?: string;
  restoreDisabled?: boolean;
  encryptedSizeBytes?: number;
}

type TextPreviewMode = "diff" | "full";

export class VersionPreviewModal extends Modal {
  private readonly renderComponent = new Component();
  private imageObjectUrl: string | null = null;
  private mode: TextPreviewMode = "full";
  private closed = false;

  constructor(
    app: App,
    private readonly preview: SynchVersionPreview,
    private readonly options?: VersionPreviewModalOptions,
  ) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    this.renderComponent.load();
    const { contentEl } = this;
    contentEl.empty();
    new Setting(contentEl).setName(t("version.previewHeader")).setHeading();
    contentEl.createDiv({
      cls: "synch-preview-path",
      text: this.preview.path,
    });

    const meta = formatPreviewMeta(this.preview, this.options?.encryptedSizeBytes);
    if (meta) {
      contentEl.createDiv({
        cls: "synch-preview-meta",
        text: meta,
      });
    }

    const showDiffToggle =
      this.preview.status === "text" && this.preview.currentText !== undefined;
    const showCopy = this.preview.status === "text";
    const showRestore = this.options?.onRestore !== undefined;
    this.mode = showDiffToggle ? "diff" : "full";

    let bodyEl: HTMLElement | null = null;
    if (showDiffToggle || showCopy || showRestore) {
      const toolbar = contentEl.createDiv({ cls: "synch-preview-toolbar" });
      if (showDiffToggle) {
        const toggle = toolbar.createDiv({ cls: "synch-preview-mode-toggle" });
        const diffButton = toggle.createEl("button", {
          cls: "synch-preview-mode-button is-active",
          text: t("version.previewDiff"),
        });
        diffButton.setAttribute("type", "button");
        diffButton.setAttribute("aria-pressed", "true");

        const fullButton = toggle.createEl("button", {
          cls: "synch-preview-mode-button",
          text: t("version.previewFullText"),
        });
        fullButton.setAttribute("type", "button");
        fullButton.setAttribute("aria-pressed", "false");

        const selectMode = (nextMode: TextPreviewMode) => {
          if (this.mode === nextMode) {
            return;
          }
          this.mode = nextMode;
          if (nextMode === "diff") {
            diffButton.addClass("is-active");
            fullButton.removeClass("is-active");
            diffButton.setAttribute("aria-pressed", "true");
            fullButton.setAttribute("aria-pressed", "false");
          } else {
            fullButton.addClass("is-active");
            diffButton.removeClass("is-active");
            fullButton.setAttribute("aria-pressed", "true");
            diffButton.setAttribute("aria-pressed", "false");
          }
          if (bodyEl) {
            this.renderTextPreview(bodyEl);
          }
        };

        diffButton.addEventListener("click", () => {
          selectMode("diff");
        });
        fullButton.addEventListener("click", () => {
          selectMode("full");
        });
      }

      if (showCopy || showRestore) {
        const actions = toolbar.createDiv({ cls: "synch-preview-actions" });
        if (showCopy) {
          const copyButton = actions.createEl("button", {
            cls: "synch-preview-copy",
          });
          copyButton.setAttribute("type", "button");
          const iconEl = copyButton.createSpan({ cls: "synch-preview-copy-icon" });
          iconEl.setAttribute("aria-hidden", "true");
          setIcon(iconEl, "copy");
          copyButton.createSpan({ text: t("version.previewCopy") });
          copyButton.addEventListener("click", () => {
            void this.copyPreviewText();
          });
        }

        if (showRestore) {
          const restoreButton = actions.createEl("button", {
            cls: "synch-preview-restore mod-cta",
            text: this.options?.restoreLabel ?? t("version.restore"),
          });
          restoreButton.setAttribute("type", "button");
          restoreButton.disabled = Boolean(this.options?.restoreDisabled);
          restoreButton.addEventListener("click", () => {
            void this.handleRestore(restoreButton);
          });
        }
      }
    }

    bodyEl = contentEl.createDiv({ cls: "synch-preview-body" });

    if (this.preview.status === "unavailable") {
      bodyEl.createEl("p", {
        cls: "synch-modal-empty",
        text: this.preview.message,
      });
      return;
    }

    if (this.preview.status === "image") {
      this.imageObjectUrl = URL.createObjectURL(
        new Blob([copyToArrayBuffer(this.preview.bytes)], {
          type: this.preview.mimeType,
        }),
      );
      const previewEl = bodyEl.createDiv({
        cls: "synch-preview-content synch-preview-image",
      });
      previewEl.createEl("img", {
        attr: {
          alt: this.preview.path,
          src: this.imageObjectUrl,
        },
      });
      return;
    }

    this.renderTextPreview(bodyEl);
  }

  onClose(): void {
    this.closed = true;
    this.renderComponent.unload();
    if (this.imageObjectUrl) {
      URL.revokeObjectURL(this.imageObjectUrl);
      this.imageObjectUrl = null;
    }
  }

  private renderTextPreview(container: HTMLElement): void {
    if (this.preview.status !== "text") {
      return;
    }

    container.empty();
    const previewText = this.preview.text;
    if (this.mode === "diff" && this.preview.currentText !== undefined) {
      renderLineDiff(container, previewText, this.preview.currentText, {
        removed: t("version.diffRemoved"),
        added: t("version.diffAdded"),
        noChanges: t("version.diffNoChanges"),
      });
      return;
    }

    if (isMarkdownPath(this.preview.path)) {
      const previewEl = container.createDiv({
        cls: "synch-preview-content",
      });
      previewEl.addClass("synch-preview-rendered");
      previewEl.addClass("markdown-rendered");
      void MarkdownRenderer.render(
        this.app,
        previewText,
        previewEl,
        this.preview.path,
        this.renderComponent,
      ).catch(() => {
        if (this.closed || this.mode !== "full") {
          return;
        }
        previewEl.empty();
        previewEl.addClass("synch-preview-raw");
        previewEl.setText(previewText);
      });
      return;
    }

    const previewEl = container.createEl("pre", {
      cls: "synch-preview-content",
      text: previewText,
    });
    previewEl.addClass("synch-preview-raw");
  }

  private async copyPreviewText(): Promise<void> {
    if (this.preview.status !== "text") {
      return;
    }

    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(this.preview.text);
        new Notice(t("version.previewCopied"));
        return;
      }
    } catch {
      // Clipboard API can fail or be denied in embedded webviews.
    }

    new Notice(t("version.previewCopyFailed"));
  }

  private async handleRestore(button: HTMLButtonElement): Promise<void> {
    const onRestore = this.options?.onRestore;
    if (!onRestore || button.disabled) {
      return;
    }

    button.disabled = true;
    try {
      const result = await onRestore();
      if (result !== false && !this.closed) {
        this.close();
      }
    } finally {
      if (!this.closed) {
        button.disabled = Boolean(this.options?.restoreDisabled);
      }
    }
  }
}

function isMarkdownPath(path: string): boolean {
  const lowerPath = path.toLowerCase();
  return lowerPath.endsWith(".md") || lowerPath.endsWith(".markdown");
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function formatPreviewMeta(
  preview: SynchVersionPreview,
  encryptedSizeBytes?: number,
): string {
  const parts: string[] = [];
  if (preview.capturedAt !== null) {
    parts.push(new Date(preview.capturedAt).toLocaleString());
  }
  if (preview.reason) {
    parts.push(formatReason(preview.reason));
  }
  if (encryptedSizeBytes !== undefined) {
    parts.push(t("version.encryptedSize", { size: formatBytes(encryptedSizeBytes) }));
  }
  return parts.join(" · ");
}

function formatReason(reason: NonNullable<SynchVersionPreview["reason"]>): string {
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
