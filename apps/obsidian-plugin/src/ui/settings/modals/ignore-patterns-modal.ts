import { matchExcludedPatterns, validateGlobPattern } from "@synch/sync-runtime/rules";
import { App, type ButtonComponent, Modal, Setting } from "obsidian";

import { t } from "../../../i18n";

const MAX_PREVIEW_FILES = 50;

export interface PatternLineError {
  line: number;
  pattern: string;
  message: string;
}

export interface ParsedPatternInput {
  patterns: string[];
  errors: PatternLineError[];
}

export function parsePatternLines(raw: string): ParsedPatternInput {
  const patterns: string[] = [];
  const errors: PatternLineError[] = [];
  const lines = raw.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed.length === 0) {
      continue;
    }
    const validationError = validateGlobPattern(trimmed);
    if (validationError !== null) {
      errors.push({
        line: index + 1,
        pattern: trimmed,
        message: validationError,
      });
    } else {
      patterns.push(trimmed);
    }
  }

  return { patterns, errors };
}

export class IgnorePatternsModal extends Modal {
  private rawValue: string;
  private errorEl: HTMLElement | null = null;
  private matchCountEl: HTMLElement | null = null;
  private matchListEl: HTMLElement | null = null;
  private saveButton: ButtonComponent | null = null;

  constructor(
    app: App,
    private readonly options: {
      initialPatterns: string[];
      vaultFilePaths: string[];
      onSubmit: (patterns: string[]) => Promise<void>;
    },
  ) {
    super(app);
    this.rawValue = options.initialPatterns.join("\n");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl?.addClass("synch-ignore-patterns-modal");

    new Setting(contentEl).setName(t("ignorePatterns.modalTitle")).setHeading();
    contentEl.createEl("p", {
      text: t("ignorePatterns.hint"),
      cls: "synch-modal-hint",
    });

    const inputSetting = new Setting(contentEl)
      .addTextArea((textArea) => {
        textArea
          .setPlaceholder(t("ignorePatterns.placeholder"))
          .setValue(this.rawValue)
          .onChange((value) => {
            this.rawValue = value;
            this.refreshPreview();
          });
        textArea.inputEl.rows = 6;
        textArea.inputEl.setAttribute("spellcheck", "false");
        textArea.inputEl.setAttribute("aria-label", t("ignorePatterns.modalTitle"));
        textArea.inputEl.classList.add("synch-ignore-patterns-textarea");
      });
    inputSetting.settingEl.addClass("synch-ignore-patterns-input-setting");

    this.errorEl = contentEl.createDiv({
      cls: "synch-ignore-patterns-error",
    });
    this.errorEl.addClass("is-hidden");
    this.errorEl.setAttribute("role", "alert");

    const previewSection = contentEl.createDiv({
      cls: "synch-ignore-patterns-preview",
    });
    this.matchCountEl = previewSection.createDiv({
      cls: "synch-ignore-patterns-count",
    });
    this.matchListEl = previewSection.createDiv({
      cls: "synch-ignore-patterns-preview-list",
    });

    const actionsSetting = new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText(t("cancel")).onClick(() => {
          this.close();
        }),
      )
      .addButton((button) => {
        this.saveButton = button;
        button.setButtonText(t("done")).setCta().onClick(() => {
          const parsed = parsePatternLines(this.rawValue);
          if (parsed.errors.length > 0) {
            return;
          }
          void this.options.onSubmit(parsed.patterns);
          this.close();
        });
      });
    actionsSetting.settingEl.addClass("synch-modal-actions");

    this.refreshPreview();
  }

  private refreshPreview(): void {
    const parsed = parsePatternLines(this.rawValue);
    const hasErrors = parsed.errors.length > 0;
    this.saveButton?.setDisabled(hasErrors);

    if (this.errorEl) {
      this.errorEl.empty();
      if (hasErrors) {
        this.errorEl.removeClass("is-hidden");
        const first = parsed.errors[0];
        this.errorEl.setText(
          t("ignorePatterns.invalidLine", {
            line: first.line,
            message: first.message,
          }),
        );
      } else {
        this.errorEl.addClass("is-hidden");
      }
    }

    const matchedPaths: string[] = [];
    if (parsed.patterns.length > 0 && this.options.vaultFilePaths.length > 0) {
      const mask = matchExcludedPatterns(
        this.options.vaultFilePaths,
        parsed.patterns,
      );
      for (let i = 0; i < this.options.vaultFilePaths.length; i += 1) {
        if (mask[i]) {
          matchedPaths.push(this.options.vaultFilePaths[i]);
        }
      }
    }

    if (this.matchCountEl) {
      this.matchCountEl.setText(
        matchedPaths.length > 0
          ? t("ignorePatterns.matchedCount", { count: matchedPaths.length })
          : t("ignorePatterns.noMatches"),
      );
    }

    if (this.matchListEl) {
      this.matchListEl.empty();
      if (matchedPaths.length === 0) {
        this.matchListEl.addClass("is-hidden");
        return;
      }
      this.matchListEl.removeClass("is-hidden");
      const preview = matchedPaths.slice(0, MAX_PREVIEW_FILES);
      for (const filePath of preview) {
        this.matchListEl.createDiv({
          text: filePath,
          cls: "synch-ignore-patterns-preview-item",
        });
      }
      const remaining = matchedPaths.length - preview.length;
      if (remaining > 0) {
        this.matchListEl.createDiv({
          text: t("ignorePatterns.matchedMore", { count: remaining }),
          cls: "synch-ignore-patterns-preview-more",
        });
      }
    }
  }
}
